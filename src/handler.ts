/**
 * /terminal RPC handler: per-workspace terminal sessions over the official
 * subprocess PTY seam.
 *
 * Pure module with no ctx dependency: `apply` wires the factory result into
 * the connection channel, tests call the factory directly. Sessions live
 * only in memory (v0.1): dsh restart clears everything; `list` on a
 * workspace with no session auto-creates one default terminal.
 *
 * Error codes come from the core RpcErrorDetailsMap (a closed union):
 * `directory-unreadable` covers unusable paths, `bad-request` covers
 * unknown sessions / capacity / exited shells, `internal` folds unexpected
 * failures.
 */
import { isAbsolute, parse } from 'node:path'
import type { RpcResult } from '@deepseek-ai/dsh-host-apiproxy/api'
import type { ConnectionRpcHandler } from '@deepseek-ai/dsh-client-connection'
import type { PtySession, PtySpawnOptions } from './pty.ts'
import {
  TERMINAL_COLS,
  TERMINAL_ROWS,
  type TerminalCreateRequest,
  type TerminalInfo,
  type TerminalListRequest,
} from './contract.ts'

export type {
  TerminalCreateRequest,
  TerminalInfo,
  TerminalListRequest,
} from './contract.ts'

/** PTY spawn seam: node-pty by default (self-managed), a fake in tests. */
export type SpawnPty = (argv: readonly string[], options: PtySpawnOptions) => PtySession

/** Shell argv by platform; overridable for tests and exotic deployments. */
export function defaultShellArgv(): string[] {
  if (process.platform === 'win32') return ['powershell.exe']
  if (process.platform === 'darwin') return ['/bin/zsh']
  return ['/bin/bash']
}

export interface TerminalHandlerOptions {
  /** PTY spawner; tests inject a fake. */
  spawnPty?: SpawnPty
  /** Shell argv; defaults to the platform shell. */
  shellArgv?: string[]
  /** Per-workspace tab cap; extra creates are refused. */
  maxPerWorkspace?: number
  /** Scrollback byte cap per session; older output is dropped. */
  scrollbackBytes?: number
  /** Replay-swallow pending cap: a pending byte run larger than any real
   * ConPTY redraw is treated as genuine output and released. */
  replayPendingLimit?: number
  /** Clock seam for createdAt. */
  now?: () => number
}

/** Windows drive-rooted or full-UNC absolute form; rejects relative and rooted drive-less forms. */
function isQualifiedAbsolutePath(path: string): boolean {
  if (!isAbsolute(path)) return false
  if (process.platform !== 'win32') return true
  // 'C:\foo' has a 3-char root; '\foo' and '/' have shorter ones; a full UNC
  // root ('\\server\share') is longer.
  return parse(path).root.length >= 3
}

/** One live terminal session: the PTY plus the output scrollback. */
interface TerminalSession {
  info: TerminalInfo
  pty: PtySession
  /** UTF-8 output accumulated since the last `clear`, kept within the cap. */
  buffer: string
  /** Characters dropped off the buffer head (keeps read cursors monotonic). */
  dropped: number
  /** Whether the top-level process exited. */
  exited: boolean
  /** Top-level process exit code; null when unknown (signal death). */
  exitCode: number | null
  /**
   * ConPTY replay-swallow state. After every resize the pty REDRAWS the
   * screen into the output stream (`\x1b[?25l` … line-by-line `\x1b[K`
   * redraw … `\x1b[?25h`): those bytes are a redraw, not output. They must
   * never enter the transcript — otherwise every drag appends a full screen
   * copy that scrolls into the client's scrollback (copyable ghost lines)
   * and re-injects on every attach replay. The swallow keeps only the
   * replay's trailing cursor-position sequence + `\x1b[?25h` in the
   * transcript (the live cursor state) and stores the FULL redraw as a
   * one-shot screen snapshot, delivered once through `read` so the client
   * can re-converge its screen model to the PTY's.
   */
  swallow: { active: boolean; pending: string }
  /** One-shot post-resize screen snapshot, cleared once delivered. */
  screen: string
}

const DEFAULT_MAX_PER_WORKSPACE = 8
const DEFAULT_SCROLLBACK_BYTES = 512 * 1024
const DEFAULT_REPLAY_PENDING_LIMIT = 64 * 1024

/** The last cursor-positioning sequence inside a replay (row/col home,
 * row/col force, column advance, or plain home) — the only state worth
 * keeping from a ConPTY redraw. */
function lastCursorSequence(replay: string): string | null {
  const pattern = /\u001b\[(?:\d+;\d+[Hf]|\d*[CH])/g
  let last: string | null = null
  for (let m = pattern.exec(replay); m !== null; m = pattern.exec(replay)) last = m[0]
  return last
}

/**
 * The channel handler function; `terminateAll` is attached for host teardown
 * (dsh shutdown): every live PTY is terminated, then all sessions are dropped.
 */
export interface TerminalChannelHandler extends ConnectionRpcHandler {
  terminateAll(): Promise<void>
}

/**
 * Create the channel handler.
 * @param options - tunables (test seams).
 * @returns handler satisfying the ConnectionRpcHandler contract.
 */
export function createTerminalHandler(options: TerminalHandlerOptions = {}): TerminalChannelHandler {
  const spawnPty = options.spawnPty
  const shellArgv = options.shellArgv ?? defaultShellArgv()
  const maxPerWorkspace = options.maxPerWorkspace ?? DEFAULT_MAX_PER_WORKSPACE
  const scrollbackBytes = options.scrollbackBytes ?? DEFAULT_SCROLLBACK_BYTES
  const replayPendingLimit = options.replayPendingLimit ?? DEFAULT_REPLAY_PENDING_LIMIT
  const now = options.now ?? Date.now
  // workspace → sessionId → session
  const sessions = new Map<string, Map<string, TerminalSession>>()
  let nextId = 0

  function sessionsOf(workspace: string): Map<string, TerminalSession> {
    let list = sessions.get(workspace)
    if (list === undefined) {
      list = new Map()
      sessions.set(workspace, list)
    }
    return list
  }

  function badRequest<T>(message: string): RpcResult<T> {
    return { ok: false, error: { code: 'bad-request', message, details: { issues: [] } } }
  }

  function directoryUnreadable<T>(path: string): RpcResult<T> {
    return {
      ok: false,
      error: {
        code: 'directory-unreadable',
        message: `terminal target is not fully qualified: ${String(path)}`,
        details: { path: String(path) },
      },
    }
  }

  /** Drop the oldest bytes when the scrollback exceeds its cap. */
function appendOutput(session: TerminalSession, text: string): void {
    if (text.length === 0) return
    if (session.swallow.active) {
      session.swallow.pending += text
      const end = session.swallow.pending.indexOf('\u001b[?25h')
      if (end < 0) {
        // The replay is still streaming (it always ends with the show-cursor
        // sequence). A pending run far beyond any real redraw means the
        // shell never replayed (or its redraw shape differs): release the
        // bytes as genuine output instead of holding them forever.
        if (session.swallow.pending.length > replayPendingLimit) {
          text = session.swallow.pending
          session.swallow = { active: false, pending: '' }
        } else {
          return
        }
      } else {
        const rest = session.swallow.pending.slice(end + '\u001b[?25h'.length)
        const replay = session.swallow.pending.slice(0, end)
        session.swallow = { active: false, pending: '' }
        const cursor = lastCursorSequence(replay)
        // The transcript keeps only the live cursor state; the FULL redraw is
        // the one-shot screen snapshot (replacing any older one).
        session.screen = replay + '\u001b[?25h'
        if (cursor === null && rest === '') return
        text = `${cursor ?? ''}\u001b[?25h${rest}`
      }
    }
    session.buffer += text
    const bytes = Buffer.byteLength(session.buffer)
    if (bytes > scrollbackBytes) {
      const target = bytes - scrollbackBytes
      let cut = 0
      let cutBytes = 0
      for (const ch of session.buffer) {
        if (cutBytes >= target) break
        cutBytes += Buffer.byteLength(ch)
        cut += ch.length
      }
      session.buffer = session.buffer.slice(cut)
      session.dropped += cut
    }
  }

  async function spawnSession(workspace: string, cwd: string, title: string): Promise<TerminalSession> {
    if (spawnPty === undefined) {
      throw new Error('terminal handler has no spawnPty provider (apply must inject the node-pty spawner)')
    }
    const pty = spawnPty(shellArgv, {
      cwd,
      // node-pty REPLACES the environment with the given object (unlike the
      // official seam's merge semantics) — spread process.env first or the
      // shell loses PATH/SystemRoot and misbehaves silently.
      env: { ...process.env, TERM: 'xterm-256color' },
      rows: TERMINAL_ROWS,
      cols: TERMINAL_COLS,
      name: 'xterm-256color',
    })
    const session: TerminalSession = {
      info: {
        id: `${workspace}-${nextId++}`,
        title,
        cwd,
        createdAt: now(),
        running: true,
      },
      pty,
      buffer: '',
      dropped: 0,
      exited: false,
      exitCode: null,
      swallow: { active: false, pending: '' },
      screen: '',
    }
    pty.onData((data) => { appendOutput(session, data) })
    pty.onExit((event) => {
      session.exited = true
      session.exitCode = typeof event.exitCode === 'number' ? event.exitCode : null
      session.info.running = false
    })
    return session
  }

  async function create(workspace: string, cwd: string, title: string): Promise<RpcResult<TerminalInfo>> {
    const list = sessionsOf(workspace)
    if (list.size >= maxPerWorkspace) {
      return badRequest(`terminal capacity reached for workspace (${maxPerWorkspace})`)
    }
    try {
      const session = await spawnSession(workspace, cwd, title)
      list.set(session.info.id, session)
      return { ok: true, value: session.info }
    } catch (error) {
      return { ok: false, error: { code: 'internal', message: `terminal spawn failed: ${String(error)}`, details: {} } }
    }
  }

  const channel: TerminalChannelHandler = async (endpoint, payload, signal): Promise<RpcResult<unknown>> => {
    if (endpoint === 'list') {
      const request = payload as TerminalListRequest | null
      const workspace = request?.workspace
      if (typeof workspace !== 'string' || !isQualifiedAbsolutePath(workspace)) {
        return directoryUnreadable(String(workspace))
      }
      let list = sessions.get(workspace)
      if (list === undefined || list.size === 0) {
        // "No record → create one": the first visit to a workspace spawns
        // its default terminal automatically.
        const created = await create(workspace, workspace, 'Terminal 1')
        if (!created.ok) return created
        list = sessions.get(workspace)
      }
      return {
        ok: true,
        value: {
          workspace,
          terminals: [...(list?.values() ?? [])].map(session => session.info),
        },
      }
    }
    if (endpoint === 'create') {
      const request = payload as TerminalCreateRequest | null
      const workspace = request?.workspace
      if (typeof workspace !== 'string' || !isQualifiedAbsolutePath(workspace)) {
        return directoryUnreadable(String(workspace))
      }
      const cwd = request?.cwd ?? workspace
      if (typeof cwd !== 'string' || !isQualifiedAbsolutePath(cwd)) {
        return directoryUnreadable(String(cwd))
      }
      const list = sessionsOf(workspace)
      const title = request?.title ?? `Terminal ${list.size + 1}`
      return create(workspace, cwd, title)
    }
    const workspace = (payload as { workspace?: unknown } | null)?.workspace
    const id = (payload as { id?: unknown } | null)?.id
    if (typeof workspace !== 'string' || typeof id !== 'string') {
      return badRequest('terminal endpoint needs workspace and id')
    }
    const session = sessions.get(workspace)?.get(id)
    if (session === undefined) return badRequest(`unknown terminal ${id} in workspace`)
    if (endpoint === 'close') {
      sessionsOf(workspace).delete(id)
      try {
        session.pty.kill()
      } catch {
        // Best effort: the process may already be gone; the tab is closed either way.
      }
      return { ok: true, value: { closed: true } }
    }
    if (endpoint === 'send') {
      const data = (payload as { data?: unknown } | null)?.data
      if (typeof data !== 'string') return badRequest('send needs a string data field')
      if (session.exited) return badRequest('terminal session has exited')
      try {
        session.pty.write(data)
      } catch (error) {
        return { ok: false, error: { code: 'internal', message: `terminal write failed: ${String(error)}`, details: {} } }
      }
      return { ok: true, value: { ok: true } }
    }
    if (endpoint === 'resize') {
      const cols = (payload as { cols?: unknown } | null)?.cols
      const rows = (payload as { rows?: unknown } | null)?.rows
      if (typeof cols !== 'number' || typeof rows !== 'number' || !Number.isFinite(cols) || !Number.isFinite(rows)
        || cols < 2 || rows < 1) {
        return badRequest('resize needs positive numeric cols and rows')
      }
      if (session.exited) return badRequest('terminal session has exited')
      // ConPTY answers every resize by REDRAWING the screen into the output
      // stream. Those bytes are a redraw, not output: swallow them (keeping
      // only the trailing cursor position) so the transcript stays a pure
      // output log — otherwise each drag appends a full screen copy that
      // scrolls into the client's scrollback as copyable ghost lines and
      // re-injects on every attach replay.
      session.swallow = { active: true, pending: '' }
      try {
        session.pty.resize(Math.floor(cols), Math.floor(rows))
      } catch (error) {
        session.swallow = { active: false, pending: '' }
        return { ok: false, error: { code: 'internal', message: `terminal resize failed: ${String(error)}`, details: {} } }
      }
      return { ok: true, value: { ok: true } }
    }
    if (endpoint === 'read') {
      const offset = (payload as { offset?: unknown } | null)?.offset
      if (typeof offset !== 'number' || !Number.isFinite(offset) || offset < 0) {
        return badRequest('read needs a non-negative numeric offset')
      }
      const total = session.dropped + session.buffer.length
      // A pending one-shot screen snapshot rides the NEXT read as a full
      // reset: the client clears its screen, replays the whole transcript
      // (pure history) and then applies the snapshot — its screen model
      // re-converges to the PTY's exactly once per resize.
      if (session.screen !== '') {
        const screen = session.screen
        session.screen = ''
        return {
          ok: true,
          value: {
            delta: session.buffer,
            offset: total,
            reset: true,
            exited: session.exited,
            exitCode: session.exitCode,
            screen,
          },
        }
      }
      // Nothing new since the client's cursor.
      if (offset >= total) {
        return { ok: true, value: { delta: '', offset: total, reset: false, exited: session.exited, exitCode: session.exitCode } }
      }
      // The cursor fell off the scrollback head: hand over the whole buffer
      // and ask the client to clear its screen first.
      if (offset < session.dropped) {
        return { ok: true, value: { delta: session.buffer, offset: total, reset: true, exited: session.exited, exitCode: session.exitCode } }
      }
      return {
        ok: true,
        value: {
          delta: session.buffer.slice(offset - session.dropped),
          offset: total,
          reset: false,
          exited: session.exited,
          exitCode: session.exitCode,
        },
      }
    }
    if (endpoint === 'clear') {
      session.buffer = ''
      session.dropped = 0
      // A pending resize snapshot is a stale redraw: it must not re-draw the
      // PTY's screen over the freshly cleared view.
      session.screen = ''
      return { ok: true, value: { offset: 0 } }
    }
    return badRequest(`unknown terminal endpoint ${JSON.stringify(endpoint)}`)
  }

  /** Host teardown: kill every live PTY and drop all sessions. */
  channel.terminateAll = async (): Promise<void> => {
    const all = [...sessions.values()].flatMap(list => [...list.values()])
    sessions.clear()
    for (const session of all) {
      try {
        session.pty.kill()
      } catch {
        // Already gone; teardown is best-effort.
      }
    }
  }

  return channel
}

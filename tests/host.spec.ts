/**
 * /terminal channel tests: the handler factory is exercised directly with a
 * fake PTY seam (recorded writes/resizes/terminations, scripted output and
 * exits) — no real shell, no host ctx.
 */
import { describe, expect, it } from 'vitest'
import type { PtySession, PtySpawnOptions } from '../src/pty.ts'
import { createTerminalHandler } from '../src/handler.ts'

interface FakePtyState {
  writes: string[]
  resizes: { cols: number; rows: number }[]
  killed: boolean
  output: (data: string) => void
  exitNow: (code: number) => void
}

function fakePty(): { pty: PtySession; state: FakePtyState } {
  const state: FakePtyState = {
    writes: [],
    resizes: [],
    killed: false,
    output: () => {},
    exitNow: () => {},
  }
  const pty: PtySession = {
    pid: 1234,
    onData: (callback) => { state.output = callback },
    onExit: (callback) => { state.exitNow = code => callback({ exitCode: code }) },
    write: (data) => { state.writes.push(data) },
    resize: (cols, rows) => { state.resizes.push({ cols, rows }) },
    kill: () => { state.killed = true },
  }
  return { pty, state }
}

/** A spawner recording every argv/options plus the PTYs it produced. */
function fakeSpawner() {
  const specs: { argv: readonly string[]; options: PtySpawnOptions }[] = []
  const ptys: FakePtyState[] = []
  const spawn = (argv: readonly string[], options: PtySpawnOptions): PtySession => {
    specs.push({ argv, options })
    const { pty, state } = fakePty()
    ptys.push(state)
    return pty
  }
  return { spawn, specs, ptys }
}

const signal = new AbortController().signal
const WORKSPACE = 'D:\\work'

describe('terminal create/list', () => {
  it('auto-creates a default terminal when a workspace has no record', async () => {
    const { spawn, specs } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn, shellArgv: ['powershell.exe'] })
    const result = await handler('list', { workspace: WORKSPACE }, signal) as {
      ok: true
      value: { workspace: string; terminals: { id: string; title: string; cwd: string; running: boolean }[] }
    }
    expect(result.ok).toBe(true)
    expect(result.value.terminals).toHaveLength(1)
    expect(result.value.terminals[0]).toMatchObject({ title: 'Terminal 1', cwd: WORKSPACE, running: true })
    expect(specs[0]).toMatchObject({ argv: ['powershell.exe'], options: { cwd: WORKSPACE, rows: 40, cols: 120 } })
  })

  it('creates a second terminal with an explicit cwd and title', async () => {
    const { spawn } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn })
    const first = await handler('list', { workspace: WORKSPACE }, signal)
    expect(first.ok).toBe(true)
    const created = await handler('create', { workspace: WORKSPACE, cwd: 'D:\\work\\sub', title: 'build' }, signal) as {
      ok: true
      value: { title: string; cwd: string; id: string }
    }
    expect(created.ok).toBe(true)
    expect(created.value).toMatchObject({ title: 'build', cwd: 'D:\\work\\sub' })
    expect(created.value.id).not.toBe((first as { value: { terminals: { id: string }[] } }).value.terminals[0]!.id)
  })

  it('refuses a workspace that is not fully qualified', async () => {
    const handler = createTerminalHandler({ spawnPty: fakeSpawner().spawn })
    const result = await handler('list', { workspace: 'relative/path' }, signal)
    expect(result).toMatchObject({ ok: false, error: { code: 'directory-unreadable' } })
  })

  it('enforces the per-workspace capacity', async () => {
    const { spawn } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn, maxPerWorkspace: 1 })
    const first = await handler('list', { workspace: WORKSPACE }, signal)
    expect(first.ok).toBe(true)
    const second = await handler('create', { workspace: WORKSPACE }, signal)
    expect(second).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })
})

describe('terminal send/read/clear', () => {
  it('forwards typed input to the PTY', async () => {
    const { spawn, ptys } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    const sent = await handler('send', { workspace: WORKSPACE, id, data: 'git status\r' }, signal)
    expect(sent).toEqual({ ok: true, value: { ok: true } })
    expect(ptys[0]!.writes).toEqual(['git status\r'])
  })

  it('returns incremental output since the client offset', async () => {
    const { spawn, ptys } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    ptys[0]!.output('prompt> ')
    const first = await handler('read', { workspace: WORKSPACE, id, offset: 0 }, signal) as { value: { delta: string; offset: number; reset: boolean } }
    expect(first).toMatchObject({ value: { delta: 'prompt> ', offset: 8, reset: false } })
    ptys[0]!.output('done\r\n')
    const second = await handler('read', { workspace: WORKSPACE, id, offset: first.value.offset }, signal) as { value: { delta: string; offset: number } }
    expect(second.value.delta).toBe('done\r\n')
    const idle = await handler('read', { workspace: WORKSPACE, id, offset: second.value.offset }, signal) as { value: { delta: string } }
    expect(idle.value.delta).toBe('')
  })

  it('signals reset when the cursor fell off the scrollback head', async () => {
    const { spawn, ptys } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn, scrollbackBytes: 16 })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    ptys[0]!.output('0123456789abcdef')
    ptys[0]!.output('XYZ')
    const result = await handler('read', { workspace: WORKSPACE, id, offset: 0 }, signal) as { value: { delta: string; reset: boolean; offset: number } }
    // The head was dropped by the cap, so offset 0 is below the cut.
    expect(result.value.reset).toBe(true)
    expect(result.value.delta).toContain('XYZ')
    expect(result.value.offset).toBe(3 + result.value.delta.length)
  })

  it('clears the buffer and resets the cursor', async () => {
    const { spawn, ptys } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    ptys[0]!.output('noise')
    const cleared = await handler('clear', { workspace: WORKSPACE, id }, signal)
    expect(cleared).toEqual({ ok: true, value: { offset: 0 } })
    const read = await handler('read', { workspace: WORKSPACE, id, offset: 0 }, signal) as { value: { delta: string } }
    expect(read.value.delta).toBe('')
  })

  it('swallows the ConPTY screen redraw after resize and delivers it once as a snapshot', async () => {
    const { spawn, ptys } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    ptys[0]!.output('Windows PowerShell banner\r\nPS> ')
    const resized = await handler('resize', { workspace: WORKSPACE, id, cols: 100, rows: 24 }, signal)
    expect(resized).toEqual({ ok: true, value: { ok: true } })
    expect(ptys[0]!.resizes).toEqual([{ cols: 100, rows: 24 }])
    // ConPTY redraws the screen (split across two chunks): the redraw body
    // must NOT enter the transcript — only the trailing cursor position.
    ptys[0]!.output('\u001b[?25l\u001b[HWindows PowerShell\u001b[K\r\nCopyright (C) Microsoft')
    ptys[0]!.output(' Corporation. All rights reserved.\u001b[K\r\n\u001b[K\r\nPS> \u001b[K\r\n\u001b[K\u001b[24;40H\u001b[?25h')
    const fullReplay = '\u001b[?25l\u001b[HWindows PowerShell\u001b[K\r\nCopyright (C) Microsoft Corporation. All rights reserved.\u001b[K\r\n\u001b[K\r\nPS> \u001b[K\r\n\u001b[K\u001b[24;40H\u001b[?25h'
    const read = await handler('read', { workspace: WORKSPACE, id, offset: 0 }, signal) as { value: { delta: string; offset: number; reset: boolean; screen?: string } }
    expect(read.value.delta).toBe('Windows PowerShell banner\r\nPS> \u001b[24;40H\u001b[?25h')
    // The snapshot rides once with a full reset (client replays transcript + snapshot).
    expect(read.value.reset).toBe(true)
    expect(read.value.screen).toBe(fullReplay)
    // Delivered once: the next read carries no snapshot.
    const next = await handler('read', { workspace: WORKSPACE, id, offset: read.value.offset }, signal) as { value: { screen?: string } }
    expect(next.value.screen).toBeUndefined()
    // Real output after the redraw passes through untouched.
    ptys[0]!.output('dir\r\n')
    const after = await handler('read', { workspace: WORKSPACE, id, offset: read.value.offset }, signal) as { value: { delta: string } }
    expect(after.value.delta).toBe('dir\r\n')
  })

  it('releases held bytes as output when no show-cursor arrives (not a redraw)', async () => {
    const { spawn, ptys } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn, replayPendingLimit: 8 })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    await handler('resize', { workspace: WORKSPACE, id, cols: 100, rows: 24 }, signal)
    // No \x1b[?25h ever arrives and the run exceeds the pending cap: real output.
    ptys[0]!.output('genuine-output')
    const read = await handler('read', { workspace: WORKSPACE, id, offset: 0 }, signal) as { value: { delta: string } }
    expect(read.value.delta).toBe('genuine-output')
  })

  it('reports exit state and refuses input after the process died', async () => {
    const { spawn, ptys } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    ptys[0]!.exitNow(0)
    await new Promise(resolve => setTimeout(resolve, 0))
    const read = await handler('read', { workspace: WORKSPACE, id, offset: 0 }, signal) as { value: { exited: boolean; exitCode: number | null } }
    expect(read.value).toMatchObject({ exited: true, exitCode: 0 })
    const listedAgain = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { running: boolean }[] } }
    expect(listedAgain.value.terminals[0]!.running).toBe(false)
    const sent = await handler('send', { workspace: WORKSPACE, id, data: 'x' }, signal)
    expect(sent).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })
})

describe('terminal close and teardown', () => {
  it('closes a session and drops it from the workspace list', async () => {
    const { spawn, ptys } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn })
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    const id = listed.value.terminals[0]!.id
    const closed = await handler('close', { workspace: WORKSPACE, id }, signal)
    expect(closed).toEqual({ ok: true, value: { closed: true } })
    expect(ptys[0]!.killed).toBe(true)
    const again = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: { id: string }[] } }
    // The workspace is empty again, so list auto-creates a fresh one.
    expect(again.value.terminals).toHaveLength(1)
    expect(again.value.terminals[0]!.id).not.toBe(id)
  })

  it('rejects unknown sessions', async () => {
    const { spawn } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn })
    const result = await handler('send', { workspace: WORKSPACE, id: 'nope', data: 'x' }, signal)
    expect(result).toMatchObject({ ok: false, error: { code: 'bad-request' } })
  })

  it('terminates every session on terminateAll', async () => {
    const { spawn, ptys } = fakeSpawner()
    const handler = createTerminalHandler({ spawnPty: spawn })
    await handler('list', { workspace: WORKSPACE }, signal)
    await handler('list', { workspace: 'D:\\other' }, signal)
    await handler.terminateAll()
    expect(ptys.every(state => state.killed)).toBe(true)
    // The workspace list is empty again afterwards.
    const listed = await handler('list', { workspace: WORKSPACE }, signal) as { value: { terminals: unknown[] } }
    expect(listed.value.terminals).toHaveLength(1) // auto-created afresh
  })
})

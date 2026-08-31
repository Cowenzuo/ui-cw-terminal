/**
 * Shared /terminal wire contract. Pure types only: both halves import this
 * module without pulling each other's runtime code into their bundles.
 *
 * Sessions are owned by a workspace (the session's current working root).
 * A workspace with no session record auto-creates a default terminal on
 * `list` — "no record, create one" is a host-side rule, not client logic.
 * Everything is in-memory: restarting dsh clears all sessions (v0.1).
 */

/** One terminal tab (a live PTY session plus its metadata). */
export interface TerminalInfo {
  /** Opaque session id. */
  id: string
  /** Display name (defaults to "Terminal <n>" within the workspace). */
  title: string
  /** Working directory the shell started in. */
  cwd: string
  /** Epoch ms of creation. */
  createdAt: number
  /** Whether the shell process is still alive. */
  running: boolean
}

/** list request: the workspace whose terminal tabs to show. */
export interface TerminalListRequest {
  workspace: string
}

/** list response: the workspace's tabs, auto-created when empty. */
export interface TerminalListResult {
  workspace: string
  terminals: TerminalInfo[]
}

/** create request: a new terminal in the workspace. */
export interface TerminalCreateRequest {
  workspace: string
  /** Shell working directory; defaults to the workspace root. */
  cwd?: string
  /** Display name; defaults to "Terminal <n>". */
  title?: string
}

/** close request: terminate the session's process tree and drop the tab. */
export interface TerminalCloseRequest {
  workspace: string
  id: string
}

/** send request: write text to the terminal input (no implicit newline). */
export interface TerminalSendRequest {
  workspace: string
  id: string
  data: string
}

/** resize request: follow the visible xterm grid (self-managed PTY resizes). */
export interface TerminalResizeRequest {
  workspace: string
  id: string
  cols: number
  rows: number
}

/**
 * read request: pull output appended since `offset` (character index into the
 * host's scrollback). Polled by the client (~100 ms) — the v0.1 transport.
 */
export interface TerminalReadRequest {
  workspace: string
  id: string
  offset: number
}

/**
 * read response. `reset` means the client's offset fell off the scrollback
 * edge (or a screen snapshot is attached — see `screen`), so `delta` carries
 * the full current buffer and the client must clear its screen before
 * writing it. `screen` is the ONE-SHOT ConPTY screen snapshot captured after
 * the latest resize: the host swallows screen redraws from the transcript
 * (they are a redraw, not output) but delivers the latest one exactly once
 * so the client can re-converge its screen model to the PTY's — applied
 * right after `delta` on a fresh screen, it draws the PTY's current state
 * without polluting the transcript or the scrollback. `exited` marks the
 * shell process gone; `exitCode` is the top-level process's code (null when
 * the provider could not report one).
 */
export interface TerminalReadResult {
  delta: string
  /** New cursor: character length of the host buffer (0 after `clear`). */
  offset: number
  reset: boolean
  exited: boolean
  exitCode: number | null
  /** One-shot post-resize screen snapshot ('' when none pending). */
  screen?: string
}

/** clear request: wipe the terminal contents (host buffer + client screen). */
export interface TerminalClearRequest {
  workspace: string
  id: string
}

/** clear response: the fresh read cursor. */
export interface TerminalClearResult {
  offset: number
}

/** Initial PTY grid; the client follows with resize after fitting xterm. */
export const TERMINAL_COLS = 120
export const TERMINAL_ROWS = 40

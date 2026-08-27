/**
 * Self-managed PTY sessions over node-pty — no official-seam indirection.
 *
 * The official subprocess terminal handle deliberately hides node-pty's
 * resize (its consumers are agent background tasks), which forces a fixed
 * grid on interactive terminals. Here the plugin spawns node-pty directly:
 * full spawn/write/resize/kill, so the visible xterm grid can follow the
 * panel (standard terminal behavior).
 *
 * node-pty is NOT declared as a dependency: the host always loads
 * `@deepseek-ai/dsh-subprocess-local` (its module top-level imports
 * node-pty), so the already-initialized module — native binding included —
 * sits in this process's require cache. Reading it from the cache avoids a
 * second native install/build for the plugin. `getNodePty` throws a clear
 * error if the host ever stops shipping it.
 */
import { createRequire } from 'node:module'

/** One live PTY session, structural subset of node-pty's IPty. */
export interface PtySession {
  readonly pid: number
  /** UTF-8 output handler; the spawner wires it to the session buffer. */
  onData(callback: (data: string) => void): void
  /** Exit handler; code is null on signal death. */
  onExit(callback: (event: { exitCode: number; signal?: number | string }) => void): void
  write(data: string): Promise<void> | void
  /** Resize the PTY grid — the capability the official seam hides. */
  resize(cols: number, rows: number): void
  kill(): void
}

/** Spawn options (structural subset of node-pty's IPtyForkOptions). */
export interface PtySpawnOptions {
  cwd?: string
  env?: Record<string, string>
  cols?: number
  rows?: number
  name?: string
}

export interface NodePtyLike {
  spawn(file: string, args: readonly string[], options?: PtySpawnOptions): PtySession
}

const require = createRequire(import.meta.url)

/**
 * Resolve the already-loaded node-pty module from the process require cache.
 * @returns the node-pty API object.
 * @throws when the host does not have node-pty loaded (subprocess-local gone).
 */
export function getNodePty(): NodePtyLike {
  const cache = require.cache
  for (const key of Object.keys(cache)) {
    const loaded = cache[key]
    if (loaded?.exports !== undefined && typeof loaded.exports.spawn === 'function') {
      return loaded.exports as unknown as NodePtyLike
    }
  }
  throw new Error('ui-cw-terminal: node-pty is not loaded in this process (subprocess-local must be mounted)')
}

/** Default PTY spawner used by the handler when no seam is injected. */
export function spawnNodePty(
  argv: readonly string[],
  options: PtySpawnOptions,
): PtySession {
  const nodePty = getNodePty()
  const file = argv[0]
  if (file === undefined) throw new Error('ui-cw-terminal: empty shell argv')
  return nodePty.spawn(file, argv.slice(1), {
    ...options,
    name: options.name ?? 'xterm-256color',
  })
}

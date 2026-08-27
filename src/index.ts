/**
 * ui-cw-terminal node half: registers the /terminal RPC channel and owns the
 * live PTY sessions for every workspace.
 *
 * `ctx.connection.rpc.handle` mounts a webserver prefix route with the
 * browser-trust fence and serves RPC envelopes. The spawn seam feeds the
 * host's `ctx.subprocess` PTY primitive; handler sessions are terminated on
 * plugin dispose (dsh shutdown) so no shell outlives the host.
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: HostConnectionService lives in rpc-host.ts, the same module that
// declares the ctx.connection Context merge — referencing it forces that
// declaration file into the program, so `ctx.connection` typechecks.
import type { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
// Type-only: dsh-subprocess declares the ctx.subprocess Context merge.
import type { SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { createTerminalHandler } from './handler.ts'

export type { TerminalInfo } from './contract.ts'

/** Services required before activation: the host Connection transport and the PTY seam. */
export const inject = ['connection', 'subprocess']

/** Node half body. */
export function apply(ctx: Context): void {
  // The handler itself is seam-pure; apply feeds it the host's PTY spawner.
  const spawnTerminal = (spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> =>
    ctx.subprocess.spawnTerminal(spec)
  const handler = createTerminalHandler({ spawnTerminal })
  ctx.effect(() => ctx.connection.rpc.handle(
    '/terminal',
    handler,
    { authority: 'trusted-host' },
  ), 'ui-cw-terminal: /terminal channel')
  // dsh shutdown: tear every PTY down with the plugin (effect cleanup runs on
  // ctx dispose; teardown is fire-and-forget — the host is already stopping).
  ctx.effect(() => () => { void handler.terminateAll() }, 'ui-cw-terminal: session teardown')
}

/**
 * ui-cw-terminal node half: registers the /terminal RPC channel and owns the
 * live PTY sessions for every workspace.
 *
 * `ctx.connection.rpc.handle` mounts a webserver prefix route with the
 * browser-trust fence and serves RPC envelopes. PTYs are self-managed
 * node-pty sessions (see pty.ts): the module is already loaded in this
 * process by the always-mounted subprocess-local plugin, and direct use
 * keeps the interactive resize channel the official seam hides. Sessions are
 * killed on plugin dispose (dsh shutdown).
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: HostConnectionService lives in rpc-host.ts, the same module that
// declares the ctx.connection Context merge — referencing it forces that
// declaration file into the program, so `ctx.connection` typechecks.
import type { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { spawnNodePty } from './pty.ts'
import { createTerminalHandler } from './handler.ts'

export type { TerminalInfo } from './contract.ts'

/** Services required before activation: the host Connection transport. */
export const inject = ['connection']

/** Node half body. */
export function apply(ctx: Context): void {
  const handler = createTerminalHandler({ spawnPty: spawnNodePty })
  ctx.effect(() => ctx.connection.rpc.handle(
    '/terminal',
    handler,
    { authority: 'trusted-host' },
  ), 'ui-cw-terminal: /terminal channel')
  // dsh shutdown: tear every PTY down with the plugin.
  ctx.effect(() => () => { void handler.terminateAll() }, 'ui-cw-terminal: session teardown')
}

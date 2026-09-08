/**
 * ui-cw-terminal node half: serves the /terminal RPC channel and owns the
 * live PTY sessions for every workspace.
 *
 * The channel is mounted by `registerRpcChannel` (./channel.ts) as a
 * webServer prefix route from this plugin's own context — deliberately NOT
 * via `ctx.connection.rpc.handle`, whose internal webServer access cannot
 * resolve for out-of-tree plugins under the current cordis inject model.
 * PTYs are self-managed node-pty sessions (see pty.ts): the module is already
 * loaded in this process by the always-mounted subprocess-local plugin, and
 * direct use keeps the interactive resize channel the official seam hides.
 * Sessions are killed on plugin dispose (dsh shutdown).
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: HostConnectionService lives in rpc-host.ts, the same module that
// declares the ctx.connection Context merge — referencing it forces that
// declaration file into the program, so `ctx.connection` typechecks.
import type { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { spawnNodePty } from './pty.ts'
import { createTerminalHandler } from './handler.ts'
import { registerRpcChannel } from './channel.ts'

export type { TerminalInfo } from './contract.ts'

/** Services required before activation: Connection (fence) and the webServer the channel mounts onto. */
export const inject = ['connection', 'webServer']

/** Node half body. */
export function apply(ctx: Context): void {
  const handler = createTerminalHandler({ spawnPty: spawnNodePty })
  ctx.effect(() => registerRpcChannel(
    ctx,
    '/terminal',
    handler,
  ), 'ui-cw-terminal: /terminal channel')
  // dsh shutdown: tear every PTY down with the plugin.
  ctx.effect(() => () => { void handler.terminateAll() }, 'ui-cw-terminal: session teardown')
}

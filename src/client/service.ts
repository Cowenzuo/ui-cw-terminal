/**
 * Terminal wire client: one thin wrapper over the generic connection RPC
 * channel. Lives in the apply world (constructed with ctx); the view receives
 * the callbacks through the register inject face.
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: the browser ConnectionHandle face (no Context merge exists on the
// client side — every plugin reaches the handle through ctx.get, this one too).
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { RpcResult } from '@deepseek-ai/dsh-host-apiproxy/api'
import type {
  TerminalClearResult, TerminalCreateRequest, TerminalInfo, TerminalListResult,
  TerminalReadResult,
} from '../contract.ts'

/** Callback face the view consumes; plain data and callbacks only. */
export interface TerminalClient {
  list(workspace: string, signal: AbortSignal): Promise<RpcResult<TerminalListResult>>
  create(request: TerminalCreateRequest, signal: AbortSignal): Promise<RpcResult<TerminalInfo>>
  close(workspace: string, id: string, signal: AbortSignal): Promise<RpcResult<{ closed: boolean }>>
  send(workspace: string, id: string, data: string, signal: AbortSignal): Promise<RpcResult<{ ok: true }>>
  resize(workspace: string, id: string, cols: number, rows: number, signal: AbortSignal): Promise<RpcResult<{ ok: true }>>
  read(workspace: string, id: string, offset: number, signal: AbortSignal): Promise<RpcResult<TerminalReadResult>>
  clear(workspace: string, id: string, signal: AbortSignal): Promise<RpcResult<TerminalClearResult>>
}

/**
 * Build the client over the current connection transport.
 * @param ctx - client root context (apply world only).
 */
export function createTerminalClient(ctx: Context): TerminalClient {
  const connection = ctx.get('connection') as unknown as ConnectionHandle
  return {
    list: async (workspace, signal) => {
      const result = await connection.rpc.call('/terminal', 'list', { workspace }, signal)
      return result as RpcResult<TerminalListResult>
    },
    create: async (request, signal) => {
      const result = await connection.rpc.call('/terminal', 'create', request, signal)
      return result as RpcResult<TerminalInfo>
    },
    close: async (workspace, id, signal) => {
      const result = await connection.rpc.call('/terminal', 'close', { workspace, id }, signal)
      return result as RpcResult<{ closed: boolean }>
    },
    send: async (workspace, id, data, signal) => {
      const result = await connection.rpc.call('/terminal', 'send', { workspace, id, data }, signal)
      return result as RpcResult<{ ok: true }>
    },
    resize: async (workspace, id, cols, rows, signal) => {
      const result = await connection.rpc.call('/terminal', 'resize', { workspace, id, cols, rows }, signal)
      return result as RpcResult<{ ok: true }>
    },
    read: async (workspace, id, offset, signal) => {
      const result = await connection.rpc.call('/terminal', 'read', { workspace, id, offset }, signal)
      return result as RpcResult<TerminalReadResult>
    },
    clear: async (workspace, id, signal) => {
      const result = await connection.rpc.call('/terminal', 'clear', { workspace, id }, signal)
      return result as RpcResult<TerminalClearResult>
    },
  }
}

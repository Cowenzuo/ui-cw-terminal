/**
 * ui-cw-terminal browser half: registers the bottom terminal dock into the
 * official `shell.overlay` slot (root-level list slot, zero official source
 * changes).
 *
 * The panel pushes the official UI up through a `#root { margin-bottom }`
 * stylesheet driven by a CSS variable (the same technique the file explorer
 * dock validates for margin-right). Its horizontal box mirrors the measured
 * conversation column, so squeezes from the built-in left sidebar and
 * right-sidebar track (files / text preview) carry through to the dock; the
 * right inset additionally clears the fileexplorer dock via CSS max() with
 * that plugin's width variable — the docks never overlap. The panel follows
 * the currently selected session's workspace
 * through the global session hooks; each workspace shows its own terminal
 * tab list (auto-created on first visit).
 */
import type { Context } from '@deepseek-ai/cordis'
// Type-only: the 'shell.overlay' SlotMap row (declared by ui-layout) and the
// ctx.locale / ctx.slots Context merges must be in the program for the
// register calls to type; the ui-renderer package now owns the `ctx.slots`
// Context merge.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer'
// The ui-session package declares the useSessions standard-prop merge.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { LocaleDict, LocaleId } from '@deepseek-ai/dsh-client-locale/client'
import { createTerminalClient } from './service.ts'
import { TerminalPanel, type TerminalInjected } from './TerminalView.tsx'
import { en, NS, zh } from './locales.ts'

/** Required services: the slot registry, the locale service, and the wire client. */
export const inject = ['slots', 'locale', 'connection']

/**
 * Browser plugin body: register the terminal dock into the overlay layer.
 * The registration rides the slot service's effect wrapper, so plugin unload
 * removes the dock.
 * @param ctx - client root context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en } satisfies Record<LocaleId, LocaleDict>), 'terminal: dictionaries')
  const client = createTerminalClient(ctx)
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'terminal',
    locale: NS,
    order: 2000,
    inject: (): TerminalInjected => ({
      list: client.list,
      create: client.create,
      close: client.close,
      send: client.send,
      resize: client.resize,
      read: client.read,
      clear: client.clear,
    }),
  }, TerminalPanel))
}

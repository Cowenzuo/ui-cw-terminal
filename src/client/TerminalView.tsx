/**
 * Terminal panel: a bottom dock rendered into the official `shell.overlay`
 * slot. Geometry is fully owned by this component — no official source
 * changes: a `#root { margin-bottom: var(--dsh-terminal-height) }` stylesheet
 * pushes the conversation area up (the fileexplorer-validated technique), the
 * panel is `position: fixed` on the bottom edge, and its right edge yields to
 * the file explorer dock through that plugin's width variable.
 *
 * One xterm instance is reused across tabs: switching tabs resets the screen
 * and replays the host scrollback (read from offset 0). Output is polled at
 * ~100 ms through the read endpoint (the v0.1 transport; the host buffer
 * keeps character cursors monotonic). The workspace list is the terminal
 * list: switching sessions swaps the visible tabs — host sessions are keyed
 * per workspace and survive the switch, only the view changes.
 */
import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import {
  IconChevronDownOutline14,
  IconChevronUpOutline14,
  IconCloseOutline16,
  IconPlusOutline16,
  IconTrashOutline16,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { RpcResult } from '@deepseek-ai/dsh-host-apiproxy/api'
import { NS } from './locales.ts'
import type { TerminalInfo } from '../contract.ts'
import type { TerminalClient } from './service.ts'
import css from './TerminalView.module.css'

/** Business callbacks injected by the register site (apply world). */
export interface TerminalInjected {
  list: TerminalClient['list']
  create: TerminalClient['create']
  close: TerminalClient['close']
  send: TerminalClient['send']
  resize: TerminalClient['resize']
  read: TerminalClient['read']
  clear: TerminalClient['clear']
}

const POLL_MS = 100
/** Default expanded height in px. */
const DEFAULT_HEIGHT = 240
/** Collapsed bar height: just the title strip (state, toggled by the button). */
const COLLAPSED_HEIGHT = 30
/** Drag floor: the smallest usable panel height, clearly above the collapsed
 * strip so "collapsed" stays a distinct state, not a drag position. */
const MIN_DRAG_HEIGHT = 80
/** Height drag ceiling: share of the viewport height the panel may reach. */
const MAX_HEIGHT_RATIO = 0.8
/** CSS variable driving the official UI push; also read by the stylesheet. */
const HEIGHT_VAR = '--dsh-terminal-height'
/**
 * Root-level push stylesheet: keeps the transition curve for the push (the
 * actual margin is applied imperatively — see applyPush — because this
 * shell's column markup is content-hashed and has proven selector-hostile).
 */
const PUSH_CSS = [
  `:root { ${HEIGHT_VAR}: ${DEFAULT_HEIGHT}px; }`,
  `#root :has(> [data-shell-overlay]) > :nth-child(2) {`,
  `  transition: margin-bottom 160ms ease;`,
  `}`,
  `:root[data-dsh-terminal-dragging] #root :has(> [data-shell-overlay]) > :nth-child(2) {`,
  `  transition: none;`,
  `}`,
].join('\n')

export function TerminalPanel(
  props: PropsRuntime<'shell.overlay'> & InjectFace<TerminalInjected> & PropsLocale<typeof NS>,
): React.JSX.Element {
  const { useSessions, list, create, close, send, resize, read, clear, t } = props
  const sessionId = useSessions(state => state.current)
  const workspace = useSessions(state => (sessionId === undefined ? undefined : state.byId[sessionId]?.cwd))

  const [terminals, setTerminals] = useState<TerminalInfo[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [heightPx, setHeightPx] = useState(DEFAULT_HEIGHT)

  const panelRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const terminalRef = useRef<Terminal | null>(null)
  const fitObserverRef = useRef<{ observer: ResizeObserver; syncSize: () => void } | null>(null)
  // Read cursor and exit state for the ACTIVE tab, kept in refs so the poll
  // interval never closes over stale state.
  const offsetRef = useRef(0)
  const exitedRef = useRef(false)
  const workspaceRef = useRef<string | undefined>(undefined)
  const activeIdRef = useRef<string | null>(null)
  // While true, the output poll stands down: a resize wipes the host buffer
  // and ConPTY replays the screen with a burst of escape sequences; writing
  // those in parallel with the reset+redraw splits sequences mid-stream and
  // their fragments flash as literal characters ({{, ;44h, ...).
  const resizingRef = useRef(false)
  workspaceRef.current = workspace
  activeIdRef.current = activeId

  /** Replay the full host buffer into the (freshly reset) terminal. */
  const replay = (id: string, onDone?: () => void): void => {
    const terminal = terminalRef.current
    if (terminal === null || workspace === undefined) {
      onDone?.()
      return
    }
    offsetRef.current = 0
    exitedRef.current = false
    terminal.reset()
    void read(workspace, id, 0, new AbortController().signal).then((result) => {
      if (result.ok) {
        terminal.write(result.value.delta)
        offsetRef.current = result.value.offset
        exitedRef.current = result.value.exited
      }
      onDone?.()
    })
  }

  /**
   * Imperatively push the conversation column up by `px` (inline style — no
   * selector fights): the column is the frame's 2nd element child, and the
   * frame is the parent of the [data-shell-overlay] layer (child order is
   * pinned by the official AppFrame: sidebar, conversation, details, overlay).
   * Only the conversation column moves; the sidebar column keeps its height.
   */
  const applyPush = (px: number): void => {
    const overlay = document.querySelector('[data-shell-overlay]')
    const column = overlay?.parentElement?.children[1]
    if (!(column instanceof HTMLElement)) return
    // Always push by the panel's current height — including the collapsed
    // bar (30px): removing the margin on collapse would let the conversation
    // column roll back down over the still-visible collapsed strip.
    column.style.marginBottom = `${px}px`
    column.style.minHeight = '0'
  }

  /**
   * Keep the panel's left edge clear of the sidebar column: the sidebar stays
   * full-height (only the conversation column is pushed), so a full-width
   * panel would cover its bottom strip. The sidebar width has no CSS
   * variable to read (unlike the file explorer dock's --dsh-fileexplorer-width
   * used by the panel's right edge), so the first frame child is measured.
   */
  const applySidebarGap = (): void => {
    const panel = panelRef.current
    const overlay = document.querySelector('[data-shell-overlay]')
    if (panel === null || overlay === null) return
    const sidebar = overlay.parentElement?.children[0]
    panel.style.left = sidebar instanceof HTMLElement ? `${sidebar.offsetWidth}px` : '0px'
  }

  // Workspace switch: reload the workspace's tab list (auto-creating its
  // default terminal) and focus the first tab. Sessions in other workspaces
  // stay alive host-side — only the view swaps.
  useEffect(() => {
    if (workspace === undefined) {
      setTerminals([])
      setActiveId(null)
      return
    }
    let cancelled = false
    setLoading(true)
    void list(workspace, new AbortController().signal).then((result) => {
      if (cancelled) return
      setLoading(false)
      if (!result.ok) return
      setTerminals(result.value.terminals)
      setActiveId(prev => (
        prev !== null && result.value.terminals.some(tab => tab.id === prev)
          ? prev
          : result.value.terminals[0]?.id ?? null
      ))
    })
    return () => { cancelled = true }
  }, [workspace, list])

  // One xterm instance for the whole panel life. The grid follows the panel:
  // the FitAddon proposes cols/rows for the container and the resize endpoint
  // mirrors them into the self-managed PTY (standard terminal behavior — the
  // official seam cannot do this, hence the direct node-pty).
  useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    let terminal: Terminal | undefined
    let reconcileTimer: number | undefined
    // ANSI 16-color palettes, theme-aware: the xterm defaults (high-saturation
    // yellow etc.) are unreadable on a light background, so each theme carries
    // its own palette — VS Code Dark+ style for dark, deepened colors for light.
    const DARK_ANSI = {
      black: '#000000', red: '#cd3131', green: '#0dbc79', yellow: '#e5e510',
      blue: '#2472c8', magenta: '#bc3fbc', cyan: '#11a8cd', white: '#e5e5e5',
      brightBlack: '#666666', brightRed: '#f14c4c', brightGreen: '#23d18b', brightYellow: '#f5f543',
      brightBlue: '#3b8eea', brightMagenta: '#d670d6', brightCyan: '#29b8db', brightWhite: '#e5e5e5',
    }
    const LIGHT_ANSI = {
      black: '#333333', red: '#c42b1c', green: '#237a57', yellow: '#897000',
      blue: '#005fbf', magenta: '#a626a4', cyan: '#007a8a', white: '#666666',
      brightBlack: '#666666', brightRed: '#e05040', brightGreen: '#2f9e6e', brightYellow: '#a08a00',
      brightBlue: '#3b78ff', brightMagenta: '#c54fbe', brightCyan: '#00b0c8', brightWhite: '#999999',
    }
    // Follow the dsh theme: the tokens live on body (dark = the
    // data-ds-dark-theme attribute), so read them live and re-apply on
    // theme switches instead of hard-coding a dark slab.
    const applyThemeColors = (): void => {
      const current = terminalRef.current
      if (current === null) return
      const styles = getComputedStyle(document.body)
      const bg = styles.getPropertyValue('--dsw-alias-bg-base').trim()
      const fg = styles.getPropertyValue('--dsw-alias-label-primary').trim()
      const dark = document.body.hasAttribute('data-ds-dark-theme')
      const palette = dark ? DARK_ANSI : LIGHT_ANSI
      current.options.theme = {
        background: bg || '#1e1e1e',
        ...(fg === '' ? {} : { foreground: fg }),
        ...palette,
        // Cursor + selection must flip with the theme too, or a dark-style
        // cursor/selection becomes invisible on a light background.
        cursor: dark ? '#ffffff' : '#1a1a1a',
        cursorAccent: dark ? '#000000' : '#ffffff',
        selectionBackground: dark ? 'rgba(59, 142, 234, 0.45)' : 'rgba(59, 142, 234, 0.30)',
        selectionForeground: dark ? '#ffffff' : '#1a1a1a',
        selectionInactiveBackground: dark ? 'rgba(59, 142, 234, 0.25)' : 'rgba(59, 142, 234, 0.18)',
      }
    }
    const themeObserver = new MutationObserver(() => { applyThemeColors() })
    try {
      terminal = new Terminal({
        cursorBlink: true,
        fontFamily: 'Consolas, "Cascadia Mono", monospace',
        fontSize: 13,
        scrollback: 2000,
        theme: { background: '#1e1e1e' },
      })
      const fit = new FitAddon()
      terminal.loadAddon(fit)
      terminal.open(host)
      terminalRef.current = terminal
      applyThemeColors()
      themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class', 'style'] })
      // The xterm textarea must hold focus for keyboard input; grab it on
      // mount and refocus after each tab switch (clicking the view also works).
      terminal.focus()
      let reconcileTimer: number | undefined
      const syncSize = (): void => {
        if (host.clientWidth === 0 || host.clientHeight === 0) return
        const proposed = fit.proposeDimensions()
        const terminal = terminalRef.current
        if (proposed === undefined || terminal === null) return
        if (terminal.cols === proposed.cols && terminal.rows === proposed.rows) return
        fit.fit()
        const workspace = workspaceRef.current
        const id = activeIdRef.current
        if (workspace === undefined || id === null) return
        void resize(workspace, id, terminal.cols, terminal.rows, new AbortController().signal).then((result) => {
          // The host cleared its scrollback on resize (ConPTY replays the
          // screen), so reconcile the view once the drag settles: pause the
          // poll, reset and replay from offset 0, then resume — or duplicated
          // banners pile up and replayed escape sequences fragment.
          if (!result.ok) return
          resizingRef.current = true
          if (reconcileTimer !== undefined) window.clearTimeout(reconcileTimer)
          reconcileTimer = window.setTimeout(() => {
            reconcileTimer = undefined
            const active = activeIdRef.current
            if (active === null) {
              resizingRef.current = false
              return
            }
            replay(active, () => { resizingRef.current = false })
          }, 250)
        })
      }
      // Fit on mount (layout may settle after open) and on container changes.
      window.setTimeout(syncSize, 0)
      const observer = new ResizeObserver(() => { syncSize() })
      observer.observe(host)
      fitObserverRef.current = { observer, syncSize }
      terminal.onData((data) => {
        const workspace = workspaceRef.current
        const id = activeIdRef.current
        if (workspace === undefined || id === null || exitedRef.current) return
        void send(workspace, id, data, new AbortController().signal).then((result) => {
          // A refused send (e.g. the shell exited mid-keystroke) must not be
          // silent: surface it in the terminal itself.
          if (!result.ok) {
            terminalRef.current?.write(`\r\n\x1b[91m${result.error.message}\x1b[0m\r\n`)
          }
        })
      })
    } catch (error) {
      // Never vanish silently: an xterm failure renders a visible placeholder
      // so the panel does not look like a layout bug.
      console.error('[ui-cw-terminal] xterm init failed:', error)
      host.textContent = String(error)
    }
    return () => {
      fitObserverRef.current = null
      if (reconcileTimer !== undefined) window.clearTimeout(reconcileTimer)
      themeObserver.disconnect()
      terminal?.dispose()
      terminalRef.current = null
    }
  }, [])
  // Tab switch: reset the screen and replay the new tab's buffer.
  useEffect(() => {
    if (activeId === null || terminalRef.current === null) return
    replay(activeId)
    terminalRef.current.focus()
    // The first fit may have run before any tab existed (syncSize bails on a
    // null activeId), so re-sync the PTY grid now that one is ready — without
    // this the PTY stays at its initial 120 columns while xterm fits wider,
    // and long lines wrap at the wrong width.
    fitObserverRef.current?.syncSize()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- replay reads the live refs.
  }, [activeId, workspace])

  // Output poll: ~100 ms incremental reads for the active tab.
  useEffect(() => {
    if (activeId === null || workspace === undefined) return
    // Host-side sessions are in-memory (v0.1): if dsh restarts, the polled
    // session is gone. Rebuild the workspace list once so the host
    // auto-creates a fresh terminal and the panel recovers without a reload.
    let reloaded = false
    const timer = window.setInterval(() => {
      if (resizingRef.current || exitedRef.current) return
      void read(workspace, activeId, offsetRef.current, new AbortController().signal).then((result) => {
        if (!result.ok) {
          if (!reloaded) {
            reloaded = true
            void list(workspace, new AbortController().signal).then((r) => {
              if (!r.ok || r.value.terminals.length === 0) return
              setTerminals(r.value.terminals)
              setActiveId(prev => (
                prev !== null && r.value.terminals.some(tab => tab.id === prev)
                  ? prev
                  : r.value.terminals[0]!.id
              ))
            })
          }
          return
        }
        const terminal = terminalRef.current
        if (terminal === null) return
        if (result.value.reset) terminal.reset()
        if (result.value.delta !== '') terminal.write(result.value.delta)
        offsetRef.current = result.value.offset
        if (result.value.exited) {
          exitedRef.current = true
          const code = result.value.exitCode
          const message = code === null ? t('state.exited') : t('state.exited.code', { code: String(code) })
          terminal.write(`\r\n\x1b[90m${message}\x1b[0m\r\n`)
        }
      })
    }, POLL_MS)
    return () => { window.clearInterval(timer) }
  }, [activeId, workspace, read, list, t])

  // Collapse/expand keeps the official UI push in sync with the panel.
  useEffect(() => {
    const panel = panelRef.current
    if (panel === null) return
    const px = collapsed ? COLLAPSED_HEIGHT : heightPx
    panel.style.setProperty(HEIGHT_VAR, `${px}px`)
    applyPush(px)
  }, [collapsed, heightPx])

  // Sidebar width tracking: the panel's left edge follows the sidebar column
  // (collapse/expand and drags change it at runtime). The right edge rides
  // the file explorer dock's --dsh-fileexplorer-width variable (CSS).
  useEffect(() => {
    applySidebarGap()
    const overlay = document.querySelector('[data-shell-overlay]')
    const sidebar = overlay?.parentElement?.children[0]
    if (!(sidebar instanceof HTMLElement)) return
    const observer = new ResizeObserver(() => { applySidebarGap() })
    observer.observe(sidebar)
    return () => { observer.disconnect() }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stable helper reading live DOM.
  }, [])

  const handleNew = (): void => {
    if (workspace === undefined) return
    void create({ workspace }, new AbortController().signal).then((result) => {
      if (!result.ok) return
      setTerminals(prev => [...prev, result.value])
      setActiveId(result.value.id)
    })
  }

  const handleClear = (): void => {
    if (workspace === undefined || activeId === null) return
    void clear(workspace, activeId, new AbortController().signal).then((result) => {
      if (!result.ok) return
      offsetRef.current = result.value.offset
      terminalRef.current?.clear()
    })
  }

  const handleClose = (id: string): void => {
    if (workspace === undefined) return
    const remaining = terminals.filter(tab => tab.id !== id)
    void close(workspace, id, new AbortController().signal)
    if (remaining.length === 0) {
      // Closing the LAST terminal means the workspace keeps one: spawn a
      // fresh tab immediately (never leave the list empty).
      void create({ workspace }, new AbortController().signal).then((result) => {
        if (!result.ok) return
        setTerminals([result.value])
        setActiveId(result.value.id)
      })
      setTerminals([])
      setActiveId(null)
      return
    }
    // More than one left: plain close, focus the adjacent tab.
    setTerminals(remaining)
    if (activeId === id) setActiveId(remaining[0]!.id)
  }

  // Height drag on the top divider; writes the CSS variable directly during
  // the gesture for zero-latency layout, then commits the value to state.
  // Text selection is suppressed for the gesture: preventDefault on the
  // pointerdown plus a body-wide user-select none while dragging (the xterm
  // area keeps its own selectable text otherwise, so the panel itself is not
  // globally unselectable).
  const startDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const panel = panelRef.current
    if (panel === null) return
    const startY = event.clientY
    const startHeight = panel.getBoundingClientRect().height
    const previousSelect = document.body.style.userSelect
    document.body.style.userSelect = 'none'
    const drag = (move: PointerEvent): void => {
      // Height clamps: never below the usable floor (80px — collapsing is a
      // distinct button state at 30px, not a drag position), never above 80%
      // of the viewport (the title bar and collapse affordance stay reachable).
      const maxHeight = window.innerHeight * MAX_HEIGHT_RATIO
      const height = Math.min(
        maxHeight,
        Math.max(MIN_DRAG_HEIGHT, startHeight + startY - move.clientY),
      )
      // Drive the panel's own height directly (React's style height only
      // commits on pointerup via setHeightPx) plus the push variable.
      panel.style.height = `${height}px`
      panel.style.setProperty(HEIGHT_VAR, `${height}px`)
      applyPush(height)
    }
    const finish = (): void => {
      window.removeEventListener('pointermove', drag)
      window.removeEventListener('pointerup', finish)
      document.body.style.userSelect = previousSelect
      document.documentElement.removeAttribute('data-dsh-terminal-dragging')
      setHeightPx(panel.getBoundingClientRect().height)
    }
    window.addEventListener('pointermove', drag)
    window.addEventListener('pointerup', finish)
    document.documentElement.setAttribute('data-dsh-terminal-dragging', '')
  }

  return (
    <div
      ref={panelRef}
      className={css.panel}
      style={{ height: collapsed ? COLLAPSED_HEIGHT : heightPx }}
      data-collapsed={collapsed || undefined}
    >
      <div
        className={css.divider}
        role="separator"
        aria-label={t('view.divider')}
        onPointerDown={collapsed ? undefined : startDrag}
      />
      <div className={css.titleBar}>
        <span className={css.title}>{t('view.title')}</span>
        <span className={css.workspace} title={workspace}>{workspace ?? t('empty.no-workspace')}</span>
        <div className={css.spacer} />
        <button
          type="button"
          className={css.collapseButton}
          aria-label={collapsed ? t('view.expand') : t('view.collapse')}
          title={collapsed ? t('view.expand') : t('view.collapse')}
          onClick={() => { setCollapsed(prev => !prev) }}
        >
          {collapsed ? <IconChevronUpOutline14 size={14} /> : <IconChevronDownOutline14 size={14} />}
        </button>
      </div>
      <div className={clsx(css.body, collapsed && css.bodyHidden)}>
        <div className={clsx(css.host, workspace === undefined && css.hostHidden)} ref={hostRef} />
        {workspace === undefined ? (
          <div className={css.message}>{t('empty.no-workspace')}</div>
        ) : (
          <div className={css.tabCol} role="tablist" aria-label={t('view.title')}>
            {terminals.map(tab => (
              <div
                key={tab.id}
                role="tab"
                aria-selected={tab.id === activeId}
                className={clsx(css.tab, tab.id === activeId && css.tabActive)}
                onClick={() => { setActiveId(tab.id) }}
                title={`${tab.title} — ${tab.cwd}`}
              >
                <span className={clsx(css.tabDot, !tab.running && css.tabDotDead)} />
                <span className={css.tabTitle}>{tab.title}</span>
                <button
                  type="button"
                  className={css.tabClose}
                  aria-label={t('tab.close')}
                  title={t('tab.close')}
                  onClick={(event) => {
                    event.stopPropagation()
                    handleClose(tab.id)
                  }}
                >
                  <IconCloseOutline16 size={12} />
                </button>
              </div>
            ))}
            {loading && <div className={css.message}>{t('state.loading')}</div>}
            <div className={css.tabTools}>
              <button
                type="button"
                className={css.toolButton}
                aria-label={t('tab.clear')}
                title={t('tab.clear')}
                onClick={handleClear}
              >
                <IconTrashOutline16 size={14} />
              </button>
              <button
                type="button"
                className={css.toolButton}
                aria-label={t('tab.new')}
                title={t('tab.new')}
                onClick={handleNew}
              >
                <IconPlusOutline16 size={14} />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

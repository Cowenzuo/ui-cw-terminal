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
import { TERMINAL_COLS, TERMINAL_ROWS, type TerminalInfo } from '../contract.ts'
import type { TerminalClient } from './service.ts'
import css from './TerminalView.module.css'

/** Business callbacks injected by the register site (apply world). */
export interface TerminalInjected {
  list: TerminalClient['list']
  create: TerminalClient['create']
  close: TerminalClient['close']
  send: TerminalClient['send']
  read: TerminalClient['read']
  clear: TerminalClient['clear']
}

const POLL_MS = 100
/** Default expanded height in px. */
const DEFAULT_HEIGHT = 240
/** Collapsed bar height: just the title strip. */
const COLLAPSED_HEIGHT = 30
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

/** Font-size floor/ceiling for the fixed-grid auto-fit. */
const MIN_FONT = 7
const MAX_FONT = 26

export function TerminalPanel(
  props: PropsRuntime<'shell.overlay'> & InjectFace<TerminalInjected> & PropsLocale<typeof NS>,
): React.JSX.Element {
  const { useSessions, list, create, close, send, read, clear, t } = props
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
  const fitRef = useRef<FitAddon | null>(null)
  // Read cursor and exit state for the ACTIVE tab, kept in refs so the poll
  // interval never closes over stale state.
  const offsetRef = useRef(0)
  const exitedRef = useRef(false)
  const workspaceRef = useRef<string | undefined>(undefined)
  const activeIdRef = useRef<string | null>(null)
  workspaceRef.current = workspace
  activeIdRef.current = activeId

  /** Replay the full host buffer into the (freshly reset) terminal. */
  const replay = (id: string): void => {
    const terminal = terminalRef.current
    if (terminal === null || workspace === undefined) return
    offsetRef.current = 0
    exitedRef.current = false
    terminal.reset()
    void read(workspace, id, 0, new AbortController().signal).then((result) => {
      if (result.ok) {
        terminal.write(result.value.delta)
        offsetRef.current = result.value.offset
        exitedRef.current = result.value.exited
      }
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
    if (px <= COLLAPSED_HEIGHT) {
      column.style.removeProperty('margin-bottom')
    } else {
      column.style.marginBottom = `${px}px`
      column.style.minHeight = '0'
    }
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

  // One xterm instance for the whole panel life; the fit addon drives the
  // fixed-grid font size (the PTY is spawned at TERMINAL_COLS x TERMINAL_ROWS
  // and never resized — v0.1).
  useEffect(() => {
    const host = hostRef.current
    if (host === null) return
    const terminal = new Terminal({
      cols: TERMINAL_COLS,
      rows: TERMINAL_ROWS,
      cursorBlink: true,
      fontFamily: 'Consolas, "Cascadia Mono", monospace',
      fontSize: 12,
      scrollback: 2000,
      theme: { background: '#0d1117' },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)
    terminalRef.current = terminal
    fitRef.current = fit
    terminal.onData((data) => {
      const workspace = workspaceRef.current
      const id = activeIdRef.current
      if (workspace === undefined || id === null || exitedRef.current) return
      void send(workspace, id, data, new AbortController().signal)
    })
    // Fixed-grid font autosize: keep TERMINAL_COLS x TERMINAL_ROWS legible in
    // whatever container size the panel reaches.
    let fitTimer: number | undefined
    const fitFont = (): void => {
      if (fitTimer !== undefined) return
      fitTimer = window.setTimeout(() => {
        fitTimer = undefined
        const proposed = fit.proposeDimensions()
        if (proposed === undefined) return
        const current = terminal.options.fontSize ?? 12
        const byCols = proposed.cols / TERMINAL_COLS
        const byRows = proposed.rows / TERMINAL_ROWS
        const scale = Math.min(byCols, byRows)
        const next = Math.min(MAX_FONT, Math.max(MIN_FONT, Math.round(current * scale * 2) / 2))
        if (next !== current) terminal.options.fontSize = next
      }, 80)
    }
    const observer = new ResizeObserver(fitFont)
    observer.observe(host)
    return () => {
      observer.disconnect()
      if (fitTimer !== undefined) window.clearTimeout(fitTimer)
      terminal.dispose()
      terminalRef.current = null
      fitRef.current = null
    }
  }, [])

  // Tab switch: reset the screen and replay the new tab's buffer.
  useEffect(() => {
    if (activeId === null || terminalRef.current === null) return
    replay(activeId)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- replay reads the live refs.
  }, [activeId, workspace])

  // Output poll: ~100 ms incremental reads for the active tab.
  useEffect(() => {
    if (activeId === null || workspace === undefined) return
    const timer = window.setInterval(() => {
      if (exitedRef.current) return
      void read(workspace, activeId, offsetRef.current, new AbortController().signal).then((result) => {
        if (!result.ok || terminalRef.current === null) return
        const terminal = terminalRef.current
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
  }, [activeId, workspace, read, t])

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
    void close(workspace, id, new AbortController().signal)
    setTerminals(prev => {
      const next = prev.filter(tab => tab.id !== id)
      if (activeId === id) setActiveId(next[0]?.id ?? null)
      return next
    })
  }

  // Height drag on the top divider; writes the CSS variable directly during
  // the gesture for zero-latency layout, then commits the value to state.
  const startDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    const panel = panelRef.current
    if (panel === null) return
    const startY = event.clientY
    const startHeight = panel.getBoundingClientRect().height
    const drag = (move: PointerEvent): void => {
      const height = Math.max(COLLAPSED_HEIGHT + 4, startHeight + startY - move.clientY)
      // Drive the panel's own height directly (React's style height only
      // commits on pointerup via setHeightPx) plus the push variable.
      panel.style.height = `${height}px`
      panel.style.setProperty(HEIGHT_VAR, `${height}px`)
      applyPush(height)
    }
    const finish = (): void => {
      window.removeEventListener('pointermove', drag)
      window.removeEventListener('pointerup', finish)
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
        <button
          type="button"
          className={css.collapseButton}
          aria-label={collapsed ? t('view.expand') : t('view.collapse')}
          title={collapsed ? t('view.expand') : t('view.collapse')}
          onClick={() => { setCollapsed(prev => !prev) }}
        >
          {collapsed ? <IconChevronUpOutline14 size={14} /> : <IconChevronDownOutline14 size={14} />}
        </button>
        <span className={css.title}>{t('view.title')}</span>
        <span className={css.workspace} title={workspace}>{workspace ?? t('empty.no-workspace')}</span>
        <div className={css.spacer} />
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
      <div className={clsx(css.body, collapsed && css.bodyHidden)}>
        {workspace === undefined ? (
          <div className={css.message}>{t('empty.no-workspace')}</div>
        ) : (
          <>
            <div className={css.tabBar} role="tablist">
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
            </div>
            <div className={css.host} ref={hostRef} />
            {loading && <div className={css.message}>{t('state.loading')}</div>}
          </>
        )}
      </div>
    </div>
  )
}

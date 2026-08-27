/**
 * ui-cw-terminal locale dictionaries. Chinese is the source language, English
 * mirrors it; both sides of every pair must stay in sync. The ui-slots type
 * import widens the namespace seat so `NS` registers as a legal locale id.
 */
import type {} from '@deepseek-ai/dsh-client-ui-slots'

export const NS = 'terminal'

export const zh = {
  'view.title': '终端',
  'view.collapse': '收起终端面板',
  'view.expand': '展开终端面板',
  'tab.new': '新建终端',
  'tab.close': '关闭终端',
  'tab.clear': '清空终端内容',
  'view.divider': '调整终端面板高度',
  'empty.no-workspace': '未选择工作区',
  'state.loading': '正在启动终端…',
  'state.exited': '进程已退出',
  'state.exited.code': '进程已退出（退出码 {code}）',
  'error.load': '终端加载失败',
} as const

export const en: Record<keyof typeof zh, string> = {
  'view.title': 'Terminal',
  'view.collapse': 'Collapse terminal panel',
  'view.expand': 'Expand terminal panel',
  'tab.new': 'New terminal',
  'tab.close': 'Close terminal',
  'tab.clear': 'Clear terminal contents',
  'view.divider': 'Resize terminal panel',
  'empty.no-workspace': 'No workspace selected',
  'state.loading': 'Starting terminal…',
  'state.exited': 'Process exited',
  'state.exited.code': 'Process exited (code {code})',
  'error.load': 'Terminal load failed',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    [NS]: keyof typeof zh
  }
}

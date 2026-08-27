# ui-cw-terminal

底部停靠的嵌入式终端面板，为 dsh web 会话区提供按工作区组织的终端列表。**零官方源码改动**。

## 一、实现介绍

### 功能总览

1. **终端列表**：底部面板 + tab 条，终端按工作区归属；切换会话工作区时显示各自对应的终端列表（切换只换视图，进程保留）
2. **无记录自动创建**：切入某工作区且该工作区无终端时，自动 spawn 默认终端（cwd = 工作区根，shell 按平台：powershell.exe / zsh / bash）
3. **操作**：新建（+）、关闭（×）、清空内容（垃圾桶图标）；面板可拖高（顶部把手）与整体收起
4. **实时输出**：100ms 轮询增量拉取（v0.1 传输层），xterm.js 渲染（ANSI 序列、光标、2000 行回滚 + 可见滚动条）
5. **标准网格**：xterm 随面板尺寸 fit，resize 实时同步到 PTY（自管 node-pty）—— 与 VS Code 终端一致，字号恒定
6. **退出感知**：shell 进程退出后 tab 状态点变红、面板提示退出码、输入自动禁用

### 架构与数据流

```
浏览器（client 半区）                 node 半区（handler）
┌─────────────────────┐              ┌──────────────────────────────┐
│ xterm.js 渲染        │  ── send ──▶ │ TerminalManager               │
│ tab 条 + 面板几何     │  ◀─ read ──  │  Map<workspace, Session[]>   │
│ fit → resize 同步    │  ── resize ─▶│  Session = PtySession        │
└─────────────────────┘              │  + 输出滚动缓冲（游标单调）     │
        ▲ RPC /terminal              └──────────────────────────────┘
        │                                ▲ node-pty（require.cache 复用）
        └──────── 官方连接通道 ───────────┘（宿主已加载的实例，零 native 安装）
```

- RPC 端点：`list / create / close / send / resize / read / clear`
- `read` 返回 `{ delta, offset, reset, exited, exitCode }`：offset 为字符游标（clear 归零、滚动裁剪后 `reset` 全量重绘）
- **PTY 自管**：官方 subprocess seam 隐藏了 node-pty 的 resize（其消费方是模型后台任务），插件直接使用宿主进程已加载的 node-pty（`require.cache` 复用，不声明依赖、不二次安装），从而支持标准 resize 交互
- 会话仅存内存（v0.1）：重启 dsh 全部清空；客户端轮询检测到会话丢失会自动重建列表

### 目录结构

```
├── cordis.patch.yml      # bundle 层：插入双面行
├── tsdown.config.ts      # node 半 + 浏览器半（xterm 内联 + CSS 注入管线）
├── src/
│   ├── contract.ts       # RPC 契约（终端信息 / 各端点请求响应）
│   ├── pty.ts            # node-pty 复用（require.cache）+ PtySession 接口
│   ├── handler.ts        # node 半区：会话管理 + PTY seam + 滚动缓冲 + resize
│   ├── index.ts          # node 半 apply：注册 /terminal 通道 + 退出清理
│   └── client/
│       ├── index.ts      # 浏览器 apply：shell.overlay 注册底部面板
│       ├── TerminalView.tsx      # 面板：tab 条 + xterm + 拖拽 + 轮询
│       ├── TerminalView.module.css
│       ├── service.ts    # RPC 客户端包装
│       └── locales.ts    # zh/en 字典 + LocaleNamespaceMap 合并
└── tests/host.spec.ts    # handler 单元测试（fake PTY seam）
```

### 加载与开发

仓库只跟踪**源码与配置**：`node_modules/`、`lib/`、`*.tgz` 不入库（见 `.gitignore`）。

```sh
pnpm install   # 拉取 npm 依赖（@xterm/xterm 等，lock 锁定）
pnpm build     # 产物 lib/index.js + lib/client.js
pnpm typecheck # tsc --noEmit
pnpm test      # vitest（12 个：自动创建/容量/增量读取/裁剪/退出/关闭/清理）
```

### 已知限制

- 输出走 RPC 轮询（100ms），非推送；高频输出有至多一轮询周期的延迟
- 会话仅本次运行，dsh 重启即清空（无持久化）；轮询会自动重建丢失的会话
- PTY 为自管 node-pty：依赖宿主已加载 subprocess-local（其顶层 import node-pty），宿主移除该插件时终端无法启动（会报清晰错误）
- 终端权限 = 宿主进程权限（沙箱由 dsh 侧策略决定）
- 面板左缘实测侧边栏宽度（官方无该 CSS 变量），右缘跟随 `--dsh-fileexplorer-width`（文件工作台）；文件工作台未安装时右缘退化为全宽

### 已知缺陷（未修复）

- **拖动面板高度（resize）后出现重复/交错的 banner 与提示符内容**（"残影"但可从 buffer
  复制，说明内容确实存在于输出流）。与早期"刷新后 banner 刷屏"疑似同根。
  排查路径（下次）：二分服务端/客户端 —— read 全量对比服务端 buffer 是否有重复内容：
  - 服务端重复 → ConPTY 在 resize 时重放/重绘输出（node-pty 1.2.0-beta.15 Windows 行为），
    考虑 resize 前暂停轮询或 resize 后清 buffer
  - 服务端干净 → xterm 5.5 在 fit/reflow（行数减少推入 scrollback）与轮询 write 并发时的
    buffer 错乱，考虑 resize 期间暂停 write 或升级 xterm 验证

---

## 二、提交信息规范

本仓库所有提交遵循以下格式。

### 格式

```
<type>: <中文摘要>

1. <要点一>
2. <要点二>
3. <要点三>
```

### type 表

| type | 用途 |
|---|---|
| `feat` | 新功能 |
| `fix` | 缺陷修复 |
| `refactor` | 重构（不改行为） |
| `docs` | 文档（README 等） |
| `chore` | 构建/版本/杂务 |

### 示例

```
fix: 终端输出乱码

1. 根因：PTY 输出按 UTF-8 解码但未固定控制台代码页
2. spawn 时注入 ENCODING_PREAMBLE 固定 UTF-8
3. 补回归测试
```

---

## 三、代码命名规范

### 文件与模块

- 双半区约定：`src/index.ts`（node apply）、`src/client/index.ts`（浏览器 apply）；契约放 `src/contract.ts`
- handler 与 client 纯模块化：handler 用注入 seam（`spawnTerminal` 等）保持可测，apply 只做接线
- 测试文件 `tests/host.spec.ts`（node 半区直测，不依赖 ctx）

### TypeScript

- 严格模式 + `noUncheckedIndexedAccess`（数组/Map 取值显式判空）
- 契约类型集中在 contract.ts，两端共用；RPC 结果一律 `RpcResult<T>` 判 `ok`
- 常量（行列数、轮询间隔、上限）模块顶部命名常量；外部可调参数走 options（测试 seam）

### React / CSS

- 组件只通过 props 收注入回调与 `t`；副作用全部 useEffect 生命周期内（轮询 interval、ResizeObserver 均清理）
- refs 存放"轮询期稳定"的值（offset/exited/activeId），避免 interval 闭包过期
- CSS Modules 类名语义化（panel/tab/host/message）；一律使用官方 `--dsw-*` token
- 面板几何：CSS 变量 `--dsh-terminal-height` 驱动 `#root` 推挤；拖拽直接写变量再落 state

### 契约 / RPC / i18n

- 端点名小写动词：`list / create / close / send / read / clear`
- 错误码只用核心 RpcErrorDetailsMap 闭集：`directory-unreadable / bad-request / internal`
- 字典：zh 为源语言，en 镜像，键 `域.动作` 点分式；新增键必须同步两侧

### 注释

- 文件头注释说明职责与"为什么"；关键机制（游标单调性、reset 语义、字体自适应）必须留注释
- 注释用中文；代码标识符用英文

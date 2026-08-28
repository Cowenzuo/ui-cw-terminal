# resize 残影与转义碎片：根因机制分析与系统性策略

> 状态：分析完成。短期缓解已实现（b4dc44f / 9ac8164 前后），本文给出机制与中长期路线。

## 一、现象谱系（按出现顺序）

| # | 现象 | 触发 | 本质 |
|---|---|---|---|
| 1 | 刷新后 banner 重复（最多 11 份） | 整页刷新 | 服务端 buffer 累积了多次 spawn 的屏幕重放 |
| 2 | 拖动高度后 banner/提示符"残影"（可复制，确实存在于流） | 拖动 resize | 每次 resize 后 ConPTY 重放屏幕内容，被当作新输出累积 |
| 3 | 输入行出现 `{{`、`;44h` 等碎片（瞬现瞬消） | 拖动 resize 期间 | 转义序列被 reset+并发写入切成半截，以字面量渲染 |

三个现象同根：**我们把"终端输出"当成了"可累积的日志流"来传输**。

## 二、根因机制

### 2.1 传输模型的根本缺陷：字节流 ≠ 终端状态

终端输出流（PTY 的 stdout）不是日志，而是**屏幕状态的变更指令流**：ANSI 序列（光标定位、清屏、SGR 着色、模式切换）描述的是"把屏幕变成什么样"，而不是"追加了一行文字"。

我们的 v0.1 架构：

```
PTY 输出 → 服务端 buffer（纯文本累积，只增不减）
        → 客户端 100ms 轮询 read(offset) 增量
        → xterm.write(增量) → 渲染
```

服务端存的是**无结构的字节串**，客户端是**追加式播放**。这个模型隐含假设：`输出流 = 单调追加的日志`。它对"命令输出"成立，对"终端状态变更"（清屏、光标移动、屏幕重放）**不成立**。

### 2.2 ConPTY 的 resize 重放行为（现象 2 的直接来源）

Windows ConPTY 在 resize 时向应用发送 `WINDOW_BUFFER_SIZE_EVENT`（[microsoft/terminal #15935](https://app.semanticdiff.com/gh/microsoft/terminal/commit/741633ef7ae964a5765914dc181b8eccbec58d68) 在优化该事件的行为）。应用（powershell/PSReadLine）收到后**重绘屏幕**，重绘产生的字节（banner、提示符、光标序列）**从 ConPTY 输出端再次进入输出流**。

- **真实终端（Windows Terminal / VS Code）**：这些重放字节被**渲染层直接消费**（重绘屏幕），不进入任何累积结构 —— 屏幕内容只有一份，重绘只是重画，无副作用。
- **我们的架构**：重放字节进入**累积 buffer** —— 每次 resize 追加一份屏幕 → 9 次 resize = 10 份 banner。客户端追加显示 → "可复制的残影"。

服务端实测（9 次 resize 后 read 全量）：`Windows PowerShell` 出现 10 次，与 resize 次数严格对应。这是已知问题族：[wezterm/portable_pty resizing duplicate lines](https://github.com/wezterm/wezterm/discussions/3363#1)（跨平台 PTY 库的 resize 重放行为）。

### 2.3 碎片闪现的机制（现象 3）

xterm 的解析器（[IParser](https://xtermjs.org/docs/api/terminal/interfaces/iparser/#interface-iparser)）**合法地支持分片输入**：一个转义序列可以跨多次 write 到达，解析器持有 pending 状态，收齐后才执行。

碎片出现的条件是**pending 状态被破坏**：
1. `terminal.reset()`（重绘对齐）**清空解析器 pending 状态** —— 这是 xterm 语义，但中断了"正在到达"的序列；
2. 我们的**轮询与 reconcile（reset+全量重绘）并发**：轮询把重放流切成小块写入的同时，reconcile 执行 reset —— 半截序列失去 pending 上下文，剩余字节被当作普通文本渲染 → `{{`、`;44h` 闪现；后续 write 到达或屏幕刷新将其覆盖 → "瞬现瞬消"。

### 2.4 结论：三层成因

1. **传输模型**：append-only 字节流无法表达终端状态语义（现象 1/2 的土壤）；
2. **平台行为**：ConPTY resize 重放屏幕（现象 2 的触发器）；
3. **写入并发**：reset 与增量写交错破坏解析器 pending（现象 3 的触发器）。

## 三、系统性策略（三层，非补丁）

### 3.1 协议层：把"重置"升级为一等概念（当前已落地）

不再把 resize 当"普通事件后的清理补丁"，而是协议内的事务：

- **服务端**：`resize` 端点执行"重放基线重置" —— 清空 scrollback，声明"此后输出是新基线"。所有**会触发屏幕重放的操作**（resize、未来可能的模式切换）统一走此语义。
- **客户端**：resize 事务期间**写入串行化** —— 暂停轮询（`resizingRef`），待拖动稳定后 `reset + 全量重绘`（单次 read、单次 write、期间无并发写），完成后恢复。**单一写入队列**是终端客户端的标准约束（xterm 文档亦要求 write 有序）。
- **代价（已文档化）**：resize 前的滚动历史不可回看 —— 这是"重放基线"语义的固有代价。

### 3.2 传输层：从"增量轮询"演进到"事件驱动 + 快照同步"（中期路线）

100ms 轮询是碎片与延迟的放大器。官方 `webServer.registerUpgrade` 允许插件注册 WebSocket 端点（鉴权需自做：同源 + 会话令牌）：

- **WS 推送**：PTY 输出经 WS 实时推送（零轮询延迟，无分片窗口）；
- **协议帧类型化**：`data`（输出增量）/ `reset`（服务端显式重置帧 —— 客户端收到即 reset+全量拉取，与本地 resize 事务同构）/ `exit`；
- **快照兜底**：重连/切 tab 时全量拉取一次（现有 read(0) 语义保留为快照通道）。

### 3.3 状态模型层：服务端维护终端状态而非字节流（长期路线）

正确的地基是**状态模型**（类似真实终端仿真器）：服务端解析 ANSI 流，维护"屏幕 buffer + 光标 + 属性 + scrollback"，客户端只同步**状态快照与增量 diff**：

- 重放（ConPTY resize）天然收敛 —— 重放只是"把屏幕画成同一个状态"，diff 为空，残影在数学上不可能；
- 碎片问题消失 —— 解析发生在服务端（单一写入者），客户端只渲染状态；
- 代价：需要移植/封装一个终端仿真核心（如 [xterm-headless](https://github.com/xtermjs/xterm.js/tree/master/headless)、Ouroboros、pyte 的 JS 对应物），以及服务端解析成本（100ms 级输出高频时 CPU）。

### 3.4 环境侧（低成本补充）

- **node-pty 升级**：当前 1.2.0-beta.15，上游持续修复 ConPTY 细节；升级后回归验证重放行为是否变化；
- **xterm 升级**：验证 reflow/解析器在新版本的行为差异。

## 四、实施状态

| 层 | 项 | 状态 |
|---|---|---|
| 3.1 | resize 重放基线重置（服务端清 buffer） | ✅ 已实现（9ac8164） |
| 3.1 | 写入串行化（resizingRef 暂停轮询 + 单次重绘） | ✅ 已实现（本轮） |
| 3.1 | 高度拖拽极限/收起语义分离 | ✅ 已实现（b4dc44f） |
| 3.2 | WebSocket 推送 + reset 帧 | ⏳ 中期（鉴权方案：同源 + 会话令牌） |
| 3.3 | 服务端状态模型（headless 仿真核心） | ⏳ 长期 |
| 3.4 | node-pty / xterm 升级回归 | ⏳ 低优先 |

## 五、参考

- [wezterm/portable_pty: duplicate lines when resizing](https://github.com/wezterm/wezterm/discussions/3363#1)
- [microsoft/terminal: ConPTY Avoid WINDOW_BUFFER_SIZE_EVENT when the viewport moves (#15935)](https://app.semanticdiff.com/gh/microsoft/terminal/commit/741633ef7ae964a5765914dc181b8eccbec58d68)
- [xterm.js IParser (分片输入与 pending 状态)](https://xtermjs.org/docs/api/terminal/interfaces/iparser/#interface-iparser)
- [microsoft/terminal: unrecognized VT sequences 穿透导致光标失步 (#19926)](https://github.com/microsoft/terminal/issues/19926)
- [microsoft/node-pty WindowsTerminal class 实现](https://deepwiki.com/microsoft/node-pty/4.2-windowsterminal-class#1)

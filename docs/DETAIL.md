# 跨通道上下文压缩守护（自动探测版）

> 定位：**给装了 bili（billion-context）的 DSH 用户用的通用插件**，解决切换模型后上下文压缩用不了的问题。只面向 DSH，不替代 bili；没装 bili 也能用（退化成「全都归我压」）。

## 它解决什么

`billion-context`（bili）只折叠它经手的流量，并让 DSH 原生自动压缩在预设里保持关闭。切到 bili 看不到的通道（WorkBuddy 经 Jet Hub、`aggregate`/`auto`、Raccoon、任意自定义 OpenAI 兼容 provider）后，长会话没有压缩器，原样把上百万 token 发给上游，一发就撞 `CONTEXT_WINDOW_EXCEEDED (400)`。

旧版靠两份手填名单（`biliProviders`、`modelWindows`）判断，每接一个新模型都要人工补表。本版**没有任何内置 provider / model 名单**：这条会话归谁压、真实窗口多大，都在运行时自动探测。

## 谁在压这条会话（ownership，自动发现）

纯靠「真实用量/本地估算」的行为指纹不可靠，实测：

- bili 折叠中的 DeepSeek 官方会话 `P/L ≈ 0.69`、增长平缓；
- 未折叠的 WorkBuddy `deepseek-v4.1-flash-sg` 实测 `P/L ≈ 0.69`、斜率也平缓——与折叠的官方通道**无法区分**，指纹会把它误判成 folded，恰好在最需要压缩的地方不压。
- bili 也会折叠它拦截到的自定义 provider（例如经 bili 代理的阿里千问兼容通道 `alqw/deepseek-v4.1-flash-1214`，`P/L ≈ 0.06–0.08`），所以按「官方 / 非官方」名字分也不成立。

因此归属改成**直接问 bili**：

1. bili 把自己的本地代理地址写在 `~/.local/state/billion-context/proxy-origin`（`{"origin":"http://127.0.0.1:<port>",...}`）。
2. 插件对它发 `GET <origin>/__bili/plugin/status?conversationId=<session id>`，bili 返回它为该会话记录的 `model`、`contextTokens`、`contextTokensAt`（它折叠后自己看到的上下文大小与时间戳）。不认识的会话回 404。
3. 判定：
   - **folded**：bili 记录的 `model` 等于当前路由的 model，且 `contextTokens` 明显小于本地表面估算（`< localSurface × foldHardRatio`，默认 0.35），且记录是新鲜的 → 不压，继续让 bili 折叠。
   - **open**：bili 不认识该会话（404）、没装 / 没状态文件、记录的 model 与当前路由不同、或记录已过期 → 归本插件压。
   - **unknown**：bili 在处理这个 model，但折叠后的大小并不低（或状态接口读不到）→ 回退到行为指纹 `evaluateFold`（保守：证据不足时判 unknown 不压）。
4. **新鲜度**：`contextTokensAt` 是 bili 结算它经手请求时打的时间戳。若本进程已看到该会话的 assistant 消息在 `contextTokensAt` 之后很久才结算（超过 `biliSettleToleranceMs`，默认 60s），说明最近这一轮不是 bili 经手的（比如同名 model 换了中转），旧记录不能否决压缩，判 open。本进程还没观测到结算时，同 model 的旧记录仍算数（它只说明 bili 拥有这条通道），等第一轮在别处结算自然作废。
5. 归属查询结果按「会话 + 路由 + seq 分段」缓存 `ownershipCacheMs`（默认 5s）；换路由不会命中旧缓存。查询失败（超时 / 连接拒绝 / 非 200）一律落到 unknown → 指纹兜底，**永不阻塞或抛出**。

### 行为指纹（兜底，`evaluateFold`）

样本是每条路由最近最多 8 个 `{prompt, local}`（真实 prompt 用量 vs 本地表面估算），原生压缩成功后清空该路由样本（避免拿压缩前后数字比）。

- `folded`：样本均值 `P/L < foldHardRatio`（默认 0.35，极低比例直接判折叠）；或 `P/L < foldSignatureRatio`（0.85）且本地历史明显增长时 `ΔP/ΔL < foldSlopeThreshold`（0.9，增长停滞）。
- `open`：均值 `P/L ≥ foldSignatureRatio`；或低比例但同步增长（斜率 ≥ 0.9，只是 tokenizer 少算）。
- `unknown`：样本不足 `foldMinSamples`（默认 2）、或低比例但本地几乎没动、斜率量不出来 → 保守不压。

## 三条用量证据

| 证据 | 来源 | 用途 |
|---|---|---|
| ① 适配器声明 | `ctx.llm.resolveModelInfo(provider, model)` 的 `context.contextWindow` / `defaultMaxTokens` | 初始窗口先验、输出预留、摘要 maxTokens 上限 |
| ② 真实用量 vs 本地估算 | `session/event` 的 `assistant/message` 结算（按会话记 `settledUsage`）、`tokenMeter.contextPressure` / `measure` | 预测下一轮 prompt 大小；指纹兜底 |
| ③ 上游溢出报文 | `agent/request-error` 的 `failure.message` | 自动学习真实窗口上限（如 `100001 tokens > 100000 maximum` → 100000）；成功用量反超旧上限时作废旧值 |

## 触发与自愈

- 阈值 = `min(realUsageThresholdRatio × 有效窗口, 有效窗口 − 输出预留 − headroom)`，默认比例 0.5。
  - 有效窗口 = 手动覆盖（如有）优先，否则 `min(适配器声明值, 学到的上限)`。
  - 输出预留取请求 `maxTokens`、适配器 `defaultMaxTokens`；对 1M 窗口默认预留 393216，比例 0.5 先到（524288）。
  - 小窗口自动封顶输出预留（≤50% 窗口）与 headroom（≤10% 窗口），不会因大输出上限算出负预算。
- 预测用量：优先用「本会话最近一次真实结算的 total + 此后本地表面的增长」；否则若请求头与路由匹配且 `tokenMeter.measure` 基线为 `usage` 用锚点；再否则用本地估算 × 该路由学到的校准系数（`P/L`，未学过用 `defaultCalibration`）。**切换路由绝不复用上一条路由的 usage。**
- 只有 `verdict === 'open'` 且（真实用量 ≥ 阈值，或 ≥ `absoluteTokenThreshold`）才触发。`absoluteTokenThreshold`（默认 350000，设 0 关闭）只是可选的额外安全线，不是主判据。
- **冷启动保守，超窗强制**：样本少于 `foldMinSamples`（默认 2）时即使 bili 说 open 也先不压；拿到 2 个真实样本后的下一次检查才可能触发。**例外**：预测 prompt 已经 `used ≥ 有效窗口` 时（`verdict` 为 `unknown` 且不是 `folded`），不再等样本，直接进入压缩，audit 的 `guard` 行带 `forced: 'over-window'`。`folded` 永不强制。
- **摘要固定走当前选中的路由**：继承原生 `BasicCompactionEngine` 并覆盖 `summarize`，目标为当前 `agent/modelSelection`，绝不回头调「上一条已应答路由」（从 DeepSeek 官方切到 WorkBuddy 时那条是 bili）。重放 system + tools + 旧消息 + 最终指令，`purpose:'compaction'`，不走 agent loop、不递归。`maxTokens` 夹到适配器 `defaultMaxTokens` 与「有效窗口 − 摘要输入估算 − 安全余量」。
- 摘要空输出、截断（MAX_TOKENS）、含图片、不小于被替换内容一律拒绝提交，fail-open 返回原请求。
- **溢出学习 + 迭代前缀压缩**：`agent/request-error` 命中上下文溢出 → 学真实窗口（有 `M` 用 `M`；只有 `N` 用 `N−1`）→ 先试整段 `compactIfNeeded`；若整段历史摘要自身超窗或失败，退到 `compactPartialPrefix`：每轮重新 `measure`，选「剩余输入预算内、更早、边界平衡的最大前缀」调 `compactRegion`，**循环直到 `surfaceTokens ≤ win`、没有可压前缀、某轮失败或达到 `partialMaxRounds`（默认 16）**；至少成功压掉一轮才 `{ kind:'retry' }`，每 step 仅一次。`overflow-recovery` 审计行带 `rounds` / `shadowedTotal`；单轮失败记 `partial-compact-failed`（含 `round`）。压完重置该路由样本。
- **防双压**：检测到当前 agent 或应用根上已有**别人的**原生 compaction 服务（如用户关了 bili 的原生引擎回来了）就跳过本插件，不挂自己的引擎。本插件自己的引擎用 `ctx.isolate('compaction')` 挂在**私有作用域**里，不占用应用根的 `compaction` 服务名：既不遮蔽别人，热重载后也不会和上一个实例残留的引擎撞名（旧版曾挂在根上导致 `service "compaction" has been registered`）。实例自己的引擎带 `__crossChannelCompactionOwn` 标记，Cordis 每次 `ctx.get()` 给新代理，所以靠标记而不是引用相等来认自己；根上若残留着带此标记的旧引擎，`hasNativeCompaction` 认它为自己人、不误判为外来压缩器，但新实例只驱动自己作用域里的引擎。

## 触发路径与防冲突

两条路径，共用同一个 `maybeCompact` guard 和同一把每会话 `compacting` 锁：

1. **`agent/pre-step`**：在 `next()` 之后（不改写 step 决策、不拦请求），用 `modelSelection` 作为当前路由；若本会话最近一次结算属于同一路由，把它作为证据。
2. **`session/event` 只记账 + `agent/turn-stopping` 收尾压缩（IM / QQ 等 pre-step 可能进不了插件作用域的会话）**：`assistant/message` 结算时只做同步小事——写审计、用真实用量校验/作废学到的上限、记下本会话的 `settledUsage`；**监听器本身不再发起任何压缩**。真正压缩发生在宿主 `await` 的 `agent/turn-stopping` 串行点（`offTurnStopping`）：此时 turn 仍然开着，摘要完成后 `compaction/end` 先落盘、`turn/end` 后落盘，合法；没赶上（例如被中止）则由下一轮 `agent/pre-step` 用记下的 `settledUsage` 继续尝试。

> **为什么不能从结算事件里直接压（v1.2.0 真机事故，2026-12-18）**：一轮最后一条 `assistant/message` 的 `session/event` 是在 `step/end`、`turn/end` 之前发出的。旧版在监听器里 `setTimeout(0)` 开压；原生 `compactSurfaceRegion` 只在开始前查一次「有没有 open turn」，压缩期间不锁 turn，于是 agent loop 的 `finally` 把 `turn/end` 写进了 `compaction/start` 与 `compaction/end` 中间。摘要照常提交成功，但会话重开时 DSH 加载校验报 `SessionFormatError: turn/end crosses an open compaction`。宿主 `agent/turn-stopping` 是串行 await 的终止检查点，在它里面 await 压缩即可让 turn 等压缩结束再关闭。

防重入规则（此前线上 `session surface changed during summarization` 的根因）：

- 摘要是独立的模型调用，它的用量结算也会触发 `session/event`。`compacting` / `summarizing` 标记期间收到的结算**不算对话证据、不触发任何检查**。
- `runEngine` 与 `compactPartialPrefix` 在驱动引擎前拿 `compacting.add(session)`，`finally` 释放；`maybeCompact` 在锁被占时记录 `already-compacting` 并返回；`agent/request-error` 同样先查锁和 `hasActiveCompaction(session)`（未闭合的 `compaction/start`）。
- `session/event` 监听器本身绝不 `await`、绝不抛错；所有异常只记审计 / 日志，聊天继续。`agent/turn-stopping` 的异常同样被包住，不会阻止 turn 结束。

## 配置（全部可选）

| 键 | 默认 | 说明 |
|---|---|---|
| `realUsageThresholdRatio` | 0.5 | 有效窗口比例阈值 |
| `absoluteTokenThreshold` | 350000 | 可选绝对安全线，0 关闭 |
| `headroomTokens` / `maxTokens` / `retainRatio` | 65536 / 65536 / 0.16 | 传给原生引擎 |
| `foldSignatureRatio` | 0.85 | 指纹兜底：真实/本地比例上限 |
| `foldHardRatio` / `foldSlopeThreshold` | 0.35 / 0.9 | 指纹兜底：极低比例直接判折叠；低比例且斜率低于此判停滞 |
| `foldMinSamples` | 2 | 至少多少个真实样本才判 open / 冷启动结束 |
| `biliSettleToleranceMs` | 60000 | bili 时间戳最多可比本会话最近结算早多少 |
| `ownershipCacheMs` | 5000 | 归属查询缓存时长 |
| `biliStateDir` | 未设 | 仅测试 / 特殊安装用；默认读 `~/.local/state/billion-context`（或 `BILI_STATE_DIR`） |
| `defaultCalibration` | 1.0 | 新路由无样本时的估算系数 |
| `reservedProviders` | `[]` | 可选显式豁免（旧 `biliProviders` 作为别名接受）；默认空 |
| `modelWindows` | `[]` | 可选手动窗口覆盖（旧字段保留）；默认空 |
| `overflowRecovery` | true | 溢出自愈开关 |
| `partialMaxRounds` | 16 | 溢出自愈里「部分前缀压缩」最多迭代几轮（1–64） |
| `audit` / `auditDir` / `learnedRoutesFile` | true / `~/.dsh/cross-channel-compaction` | 诊断审计与路由账本位置 |

## 验证与回滚

- 关闭插件：在插件管理器禁用 `include:cross-channel-compaction` 即可，bili 与原生行为恢复原样（`ctx.compaction` 由本插件挂载的引擎随 fiber 释放）。
- 诊断：`<home>/cross-channel-compaction/audit.jsonl`
  - `apply`：加载时的阈值 / 归属相关配置；
  - `guard`：每次检查的 `route/used/source/win/learned/threshold/ratio/localSurface/verdict/samples/ownership/bail`（`bail` 取值：`compacted`、`not-armed`、`cold-start`、`folding-guard`、`gap`、`already-compacting`、`active-compaction`、`native-present`、`compact-error` 等）；
    - 超窗强制的 `compacted` 行额外带 `forced: "over-window"`；
  - `assistant-usage`、`overflow-learned`、`overflow-recovery`（成功行带 `rounds` / `shadowedTotal`）、`partial-compact-failed`、`cap-invalidated`、`engine` / `engine-adopted`、`log`。`assistant-usage` 只是记账；压缩由随后的 `guard` 行（`bail: compacted` 等）体现。
  - 路由账本 `routes.json` 只存数字（学到的窗口、最大成功用量、最近样本、校准），不含提示词正文与任何凭据。
- 不要拿已经超限的老会话或正在聊的会话做实验；用新会话验证。
- 测试（都在 `test/`）：
  - `pure.test.mjs`：纯函数（Node 原生 `node --test test/pure.test.mjs`）。
  - `guard.test.mjs`、`ownership.test.mjs`、`summary-pin.test.mjs`、`exports.test.mjs`：需要 DSH 安装树的 Cordis / 真实 `BasicCompactionEngine`，用 Electron-as-Node 跑：
    `ELECTRON_RUN_AS_NODE=1 DSH_INSTALL_DIR=<安装>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh "<安装>/DeepSeek Harness.exe" --test test/guard.test.mjs test/ownership.test.mjs test/summary-pin.test.mjs test/exports.test.mjs`
  - 宿主模块由 `test/host.mjs` 从环境变量 / 可执行文件推断（`DSH_TEST_ANCHOR` 可直接指向宿主 `package.json` 或 `@deepseek-ai/dsh` 目录），不硬编码机器路径。
  - 所有测试都用临时目录（`auditDir` / `biliStateDir` 指向 tmp），**不会写 live 的 `~/.dsh/cross-channel-compaction`，也不会碰真实 bili 状态**；`ownership.test.mjs` 用本地 mock HTTP 扮演 bili 的 `/__bili/plugin/status`。

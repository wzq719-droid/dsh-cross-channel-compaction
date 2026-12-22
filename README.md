# dsh-cross-channel-compaction

**给装了 [bili（billion-context）](https://www.npmjs.com/package/billion-context) 的 [DSH（DeepSeek Harness）](https://github.com/deepseek-ai) 用户用的通用插件：解决切换模型后上下文压缩用不了的问题。**

bili 会折叠它经手的流量，并让 DSH 原生自动压缩在预设里保持关闭。当你切到 bili 不折叠的通道（其他厂商的模型、自建中转、聚合路由、任意自定义 provider），长会话就没有压缩器了，上下文一路涨到撞上游的 `CONTEXT_WINDOW_EXCEEDED (400)`。

这个插件不要求你维护任何 provider / model 名单：**它自己判断每条会话归谁压**。bili 在管的通道不打扰；其余的通道自动用 DSH 原生压缩兜底。

> 定位：只服务 DSH；以 bili 已安装为前提设计（没装 bili 也能用，只是退化成「全都归我压」）。不是跨 harness 的通用中间件，也不替代 bili。

## 它做什么

- **自动归属判定**：读 bili 本地状态（`~/.local/state/billion-context/proxy-origin`），调它的 `/__bili/plugin/status?conversationId=<会话>`，看 bili 记录的 model 与折叠后上下文大小：
  - bili 在处理**当前模型**且折叠后很小 → `folded`，不压；
  - bili 不认识这条会话 / 记录的是别的 model / 记录已过期 → `open`，归我们压；
  - bili 在处理这个 model 但数值不能证明折叠 / 接口不可达 → `unknown`，退回**行为指纹**（真实 prompt 用量 vs 本地估算：低比例且增长停滞才算折叠，保守不误压）。
- **提前触发**：按「预测的真实 prompt 用量 ≥ 有效窗口 × 50%」或可选的绝对安全线（默认 350000）触发。窗口先取适配器声明值，再用真实溢出报文学习上限；成功用量反超旧上限时自动作废旧值。
- **摘要走当前路由**：继承 DSH 内置 `BasicCompactionEngine`，把摘要调用固定到**当前选中的路由**，绝不回头调上一条已应答的路由（那条可能正是 bili 的通道）。
- **溢出学习 + 迭代前缀压缩**：上游报上下文溢出时学习真实窗口、压一次、重试该 step 一次；整段摘要自身放不下时退一步只压预算内的一段前缀，并**一轮接一轮继续压**（每轮重新量 surface、选能塞进剩余预算的最大平衡前缀）直到 surface 回到窗口内、没有可压的前缀或某轮失败为止（上限 `partialMaxRounds`，默认 16 轮）。摘要调用走当前路由、真实计量，不再用虚拟的 1M 窗口假设。
- **跨通道兜底**：IM（QQ / 飞书等）会话的 `agent/pre-step` 可能进不了插件作用域，插件监听 `session/event` 的结算只做记账（真实用量、学到的上限、作废过期上限），真正压缩放在宿主 `await` 的 `agent/turn-stopping` 串行点（或下一轮 `agent/pre-step`）——**绝不会在 turn 收尾的空档里启动压缩**，日志不会出现 `turn/end` 落在未闭合压缩事务中间的非法交错。
- **防重入**：同一会话同时只允许一个压缩事务；压缩期间（包括摘要调用自身的用量结算）到达的事件不会触发第二次压缩。
- **冷启动保守（但超窗时强制压）**：新路由先攒 2 个真实样本；样本不够时不压——**除非预测 prompt 已经 ≥ 有效窗口**（`used ≥ win`），此时不再等样本、立刻尝试压缩（audit 的 `guard` 行会带 `forced: "over-window"`）。已经被 bili 折叠的通道（`verdict: folded`）永不被强制。
- **全可选配置**：默认值即可用；`reservedProviders` 可显式豁免某个 provider，`modelWindows` 可手动覆盖窗口（都不需要）。

## 安装

前提：已安装 DSH 与 bili（`billion-context`）。

1. 把本目录放进 DSH 的插件目录（或任意本地路径）。
2. 在 DSH 桌面端 → 插件管理里安装 / 启用 `@local/dsh-cross-channel-compaction`（等价于在 profile 的 `package.json` 里加 `link:` 依赖，并把 `@local/dsh-cross-channel-compaction` 加进 `dsh.profile.bundles`）。
3. 重启 DSH。插件通过 `package.json` 的 `dsh.bundle.patch` 自动插入 `cordis.patch.yml`，不需要手改配置。

从 GitHub 仓库安装：

```bash
dsh plugin --profile desktop add "https://github.com/wzq719-droid/dsh-cross-channel-compaction.git"
```

> 本插件依赖 DSH 安装树里的 `@deepseek-ai/dsh-compaction-basic`、`@deepseek-ai/dsh-llm` 等宿主模块；升级 DSH 后如果内部 API 有变，需要跟着适配。

## 配置（全部可选）

写进 profile 的 `cordis.patch.yml` 的 `cross-channel-compaction` 配置节即可；不写就用默认值。

| 键 | 默认 | 说明 |
|---|---|---|
| `realUsageThresholdRatio` | `0.5` | 触发比例：预测真实 prompt ≥ 有效窗口 × 该值 |
| `absoluteTokenThreshold` | `350000` | 可选绝对安全线；`0` 关闭 |
| `headroomTokens` / `maxTokens` / `retainRatio` | `65536` / `65536` / `0.16` | 传给原生压缩引擎 |
| `foldSignatureRatio` | `0.85` | 指纹兜底：真实/本地比例上限 |
| `foldHardRatio` / `foldSlopeThreshold` | `0.35` / `0.9` | 指纹兜底：极低比例直接判折叠；低比例且增长斜率低于此判停滞 |
| `foldMinSamples` | `2` | 至少多少个真实样本才判 open / 结束冷启动 |
| `biliSettleToleranceMs` | `60000` | bili 的 `contextTokensAt` 最多可比本会话最近结算早多少 |
| `ownershipCacheMs` | `5000` | 归属查询缓存时长 |
| `biliStateDir` | 未设 | 仅测试 / 特殊安装：bili 状态目录（默认 `~/.local/state/billion-context`） |
| `defaultCalibration` | `1.0` | 新路由无样本时的估算系数 |
| `reservedProviders` | `[]` | 显式豁免的 provider 名单（不区分大小写）；默认空 |
| `modelWindows` | `[]` | 可选手动窗口覆盖（`{provider, model, contextWindow}`）；默认空 |
| `overflowRecovery` | `true` | 溢出自愈开关 |
| `audit` / `auditDir` / `learnedRoutesFile` | `true` / `~/.dsh/cross-channel-compaction` | 诊断审计与路由账本位置 |

## 诊断

`<home>/cross-channel-compaction/audit.jsonl`（默认 `~/.dsh/cross-channel-compaction/audit.jsonl`）逐行记录：

- `apply`：加载时的阈值与归属配置；
- `guard`：每次检查的路由、预测用量、窗口、阈值、`verdict`（`open` / `folded` / `unknown`）、`ownership`（`state` / `reason` / bili 记录的 model）、`bail`（`compacted`、`not-armed`、`cold-start`、`folding-guard`、`gap`、`already-compacting`、`native-present` 等）；
- `assistant-usage`、`overflow-learned`、`overflow-recovery`、`cap-invalidated`、`engine`、`log`。

`routes.json` 只存数字（学到的窗口、最大成功用量、最近样本、校准系数），**不含提示词正文、消息内容或任何凭据**。

## 回滚

在插件管理器里禁用 `include:cross-channel-compaction`（或从 profile 的 bundles 移除）。插件挂载的引擎在自己的隔离作用域里，随 fiber 释放；bili 与 DSH 原生行为恢复原样。

## 测试

```bash
# 纯函数（Node 原生即可）
node --test test/pure.test.mjs

# 集成测试：需要已安装的 DSH 宿主模块，用 DSH 可执行文件以 Node 模式运行
ELECTRON_RUN_AS_NODE=1 "<DSH 安装目录>/DeepSeek Harness.exe" --test test/guard.test.mjs test/ownership.test.mjs test/summary-pin.test.mjs test/exports.test.mjs
```

- 宿主模块定位：`test/host.mjs` 会从 `DSH_INSTALL_DIR` / `DSH_PROFILE_DIR` / `DSH_TEST_ANCHOR`（指向宿主 `package.json` 或 `@deepseek-ai/dsh` 目录）或当前可执行文件推断，不硬编码路径。
- 所有测试都在系统临时目录里跑（`auditDir` / `biliStateDir` 指向 tmp），**不会写真实 `~/.dsh/cross-channel-compaction`，也不会碰真实 bili 状态**；`ownership.test.mjs` 用本地 mock HTTP 扮演 bili 的状态接口。
- 测试覆盖：指纹/阈值/账本/配置（13）、guard 决策与原生引擎 + 超窗强制 / 迭代前缀回归（16）、归属判定 / IM 兜底 / 防重入 / turn 收尾时序回归（15）、摘要路由与截断（3）、导出面（1）。

## 已知边界与诚实披露

- **面向 DSH**：依赖 DSH 内部模块（`@deepseek-ai/dsh-compaction-basic`、`@deepseek-ai/dsh-llm`）与 Cordis 作用域机制；DSH 大版本升级可能需要适配。
- **bili 私有端点**：`/__bili/plugin/status` 是 bili 自己的本地接口，不是公开协议；bili 升级若改了字段，归属判定会落到 `unknown` → 行为指纹兜底（不会崩，但可能不再那么准）。
- **行为指纹不是万能**：曾实测到未折叠的通道与折叠通道 P/L 接近，所以指纹只作为兜底，主判据是 bili 状态；指纹保守，证据不足时不压。
- **首次可能吃一次 400**：全新路由没有真实样本时先冷启动；若模型声明窗口虚高，可能先撞一次上游溢出，由「溢出学习 + 重试」自愈。若换到的路由窗口比当前 surface 小很多（比如 1M 换 10 万），预压缩要迭代多轮前缀压缩，慢但会压到窗口内。
- **只在真机验证过 Windows 桌面版 DSH**；其它平台理论上同构，但未实测。

## 许可

MIT

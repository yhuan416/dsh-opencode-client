> **2.0 update**: the blocking `opencode_subagent` tool (and `POST /delegate`) was removed in
> 2.0.0. Everything below describes the async `opencode_delegate` path and the native
> `opencode-<serverId>` provider. Attachments are unsupported on the async path — put the files in
> the remote workspace instead (the 1.5.0 blocking tool that accepted them was removed in 2.0.0).

# dsh subagent seam 对接分析（dsh 0.2.2-rc.4）

> 目的：回答"**opencode 能不能作为 dsh 的子智能体被调用，能插多深**"。
> 依据：dsh 0.2.2-rc.4 源码契约（`@deepseek-ai/dsh-subagent`、`dsh-tool-subagent`、`dsh-agent-team`）+ 本插件实现 + 真机验证（server-a/server-b，opencode 2.3.0）。
> 关联：[docs/opencode-v2-deeper-integration.zh.md](opencode-v2-deeper-integration.zh.md)（opencode 侧的深度整合盘点）。

---

## 0. 结论（TL;DR）

1. **可以，而且已经是"一等公民"形态**：opencode 会话作为 dsh 子智能体有两种已验证的调用方式：
   - **原生 provider 工具**：provider 是 `opencode-<serverId>`，profile 用 `@deepseek-ai/dsh-tool-subagent` 加一行工具、`toolName` 自由命名（示例 `opencode_subagent_n100` / `opencode_subagent_m65`，与 README 一致）——异步启动、立即返回子代理名、结束时由 runtime 送结算通知回父会话；
   - **通用委派工具**：本插件的 `opencode_delegate`（一次性/续聊、可带 agent/model/schema）。
2. **当前形态**：`outputSchema: true`（prompt 约束 + 本地校验，成功返回 `structured`），其余 3 个 capability 仍 `false`；`stopReason` 覆盖 `completed/aborted/error/max-tokens/refusal`。
3. **还能诚实提升 1 处**：`agentOptions`（需配合模型映射配置，见 §3.3）；另有生命周期事件可接（§3.7，已由委派台账以另一种落点覆盖）。
4. **3 件事不是"没做"而是 seam 语义不允许**（都需要本地 Agent 或本地 inbox）：
   - 子代理续聊 / `send_message` steer（外部 start-only 后端在 `deliverToMember` → `requireLocalActivation` 处被拒）；
   - agent-team teammate（要求 `mode === "continuable"` 的本地子代理）；
   - `prepareContinuable`（continuable 子代理必须由本地 Agent 承载）。
   → opencode 的"续聊"只能走 seam 之外的 `opencode_prompt`（本插件已提供）。

---

## 1. seam 契约（0.2.2-rc.4）

**Provider 对象**（`ctx.subagents.registerProvider(provider)`）：

| 字段 | 含义 |
|---|---|
| `name` | 全局唯一 provider 名；本插件为 `opencode-<serverId>` |
| `capabilities` | `{agentOptions, agentPreset, outputSchema, depthLimit}`，服务在 `start` 前校验，未声明能力被请求会在 start 前拒绝（不会"接受后忽略"） |
| `inheritsParentContext` | 子代理是否看到父会话已完成回合（外部后端为 `false`，决定工具描述措辞） |
| `agentRouteDefaults?` | provider 自带的 provider/model 默认路由（需 `agentOptions`） |
| `start?(request)` | 外部后端：返回 `{id, result, dispose}`；支持并发、独立取消 |
| `prepareContinuable?(request)` | 本地后端/可续子代理的创建钩子；**方法存在即选择本地激活**，外部实现不适用 |

**`start` 收到的 request**：`cwd`（绝对路径）、`prompt: ContentBlock[]`、`parent: Agent`（精确的父 Agent，用于审批/提问归属）、`signal`（唯一取消通道）、`label?`（工具层的 `description`）、以及按能力启用时才会有的 `agentPreset` / `agentOptions {provider, model, reasoningEffort, maxTokens}` / `outputSchema` / `maxDepth`。
本插件另外依赖一个**未文档化但当前成立**的行为：`SubagentManager.startExternalNamed` 解构
`{provider, delivery, childId, name}` 后把其余 spec 字段原样透传给 `provider.start()`；插件用私有 key
`opencodeSelection`（`{agent?, model?, title?}`）承载远端 OpenCode 的每次调用选择。已对 dsh
`0.2.2-rc.5` 源码核实；若未来 seam 开始裁剪未知字段，provider 会降级为「server 默认」而不报错。

**返回的 run**：`id`（跨 parent/provider/session 唯一）、`result`（**永不 reject**，resolve `{output, structured?, diagnostic?, stopReason}`；`output` 取"最后一条非空 assistant 消息"）、`dispose()`（幂等：取消 + 等待退出）。

**stopReason**（merge-extensible）：`completed | aborted | error | max-tokens | refusal`。

**服务面**：`registerProvider`、`resolveMaxDepth`、`rootOf`、`namesOf`、`listDescendants`、`sendMessage`、`interrupt(target, {kind:'user'|'ancestor'})`；生命周期事件 `subagent/start`、`subagent/end`（携带 `runId/provider/parentSessionId/id/local/stopReason/lastAssistantMessage`）。激活层还给子代理分配 `name`（`agent-N`，或父链命名后的 `a/b` 路径）与 `delivery: 'parent' | 'caller'`。

**工具层**（`dsh-tool-subagent`，per-provider 配置）：参数 `cwd`/`description`/`name`/`prompt`，按能力追加 `agentPreset`、模型选择（`modelSelection: true` + `agentOptions` 时出现，配合 `list_subagent_models`）、`maxDepth`（或 `provider-managed`）；描述文案会按 `prepareContinuable` 是否存在自动切换"可用 send_message 续聊/不支持后续消息"（**本插件当前命中后者**）。工具启动后立即返回子代理名，结算通知回父会话（摘要 + 收尾文本 + 可选 structured + diagnostic）。

### 1.1 DSH 侧能挂 opencode 的三个"插座"

| 插座 | 形态 | 当前是否可用 | 受 capability 门控 |
|---|---|---|---|
| **① per-provider 工具**：`opencode_subagent_n100` / `_m65`（provider `opencode-<serverId>`） | `dsh-tool-subagent` 以本插件 provider 起一次性子代理；异步 + 结算通知 | ✅ 已启用并验证 | 模型选择需 `agentOptions` + 工具行 `modelSelection: true`；`maxDepth` 只能 `provider-managed` |
| **①′ 路由工具**：`opencode_subagent_auto` | provider 换成 `opencode-auto`：每次 start 在 server-a/server-b 间自动选（directory → sticky → least-busy → round-robin，失败自动换台） | ✅ 0.3.0 已实现并真机验证 | 同 ①；`routing` 配置可调策略 |
| **② workflow 引擎后端**：`workflow(script)` 里的 `agent(prompt, opts)` | `workflow-ptc` 的 `provider` 配置（默认 `spawn`）决定所有 `agent()` 子代理跑在哪个后端；可改成 `opencode-server-a` | ⚙️ 配置级可用（未切换） | `opts.schema` 需 `outputSchema`；`opts.provider/model`（LLM 路由覆盖）需 `agentOptions`；并发上限 `maxConcurrentAgents`（默认 ≤16）、`maxTotalAgents`（默认 1000） |
| **③ 本插件自有 delegate 工具** `opencode_delegate` | seam 之外：一次性/续聊、agent/model/schema、`opencode_prompt` 续聊、`opencode_progress` 进度 | ✅ 已启用 | 无（插件自管）；附件不支持，放进远端工作区 |

> workflow 后端是**配置级**深度集成：`workflow-ptc` 在 profile 的 agent 工具组里默认 `provider: spawn`（本地子代理），把它改成 `provider: opencode-server-a` 后，workflow 脚本里每个 `agent()` 都会变成远端 opencode 会话（`cwd` 经插件的 `pathMap` 映射）。代价：远端并发/成本/延迟；脚本里 `agent(prompt, {schema})` 已可用（provider 自 1.4.0 起广告 `outputSchema`），`{provider,model}` 仍待 `agentOptions`。

---

## 2. 插件当前映射与验证

| seam | 本插件 |
|---|---|
| provider name | `opencode-<serverId>`（多 server 各一个） |
| capabilities | `outputSchema: true`；`agentOptions` / `agentPreset` / `depthLimit` 为 `false`（远端无法兑现，start 前拒绝） |
| inheritsParentContext | `false` |
| start | 复用 `lib/session-run.js`：`ensureSession`（v2 用 `location.directory` + agent/model）→ `prompt` → 等待 execution/idle 完成 |
| id | 远端会话 id（`ses_...`） |
| output | 最后一条 assistant 文本（v2 `content[]` 的 text parts）；请求带 `outputSchema` 且本地校验通过时同时返回 `structured`，不匹配则 `stopReason: error` + diagnostic |
| stopReason | `completed`（白名单：`stop`/`tool-calls`）/ `aborted` / `error` / `max-tokens`（finish=length）/ `refusal`（content-filter/safety），diagnostic ≤4096B |
| dispose | 幂等：abort controller + 远端 `interrupt`，等待结算 |
| 父 Agent 归属 | `activeRuns[agent]` 携带 `request.parent` → 审批卡/提问落到正确 dsh agent |
| 工具行 | profile 里 `tool-opencode-server-a/server-b`，`maxDepth: provider-managed` |

**真机证据（2026-11-20，opencode 2.3.0）**：

- `opencode_subagent_n100` / `opencode_subagent_m65` 启动后分别返回 `NATIVE_PROVIDER_SERVER_A_OK` / `NATIVE_PROVIDER_SERVER_B_OK`（异步启动 + 结算通知正常）；
- 远端 child session：父会话用 `task` 派生 `ses_e07ac7d25…`（`parentID` 正确、agent=general、succeeded），`opencode_children` 正确列出；
- 历史 seam 直测（OpenCode 1.18.31，v1 已移除）：`capabilities` 全 false、`activeRuns.agent is parent: true`、`result.stopReason=completed`、`dispose` 幂等、abort 路径 0.0s 结算。

---

## 3. 差距分析（按 capability）

### 3.1 `outputSchema`：**已实现（1.4.0）**

seam 允许外部后端自行用"prompt 约束 + 本地校验"满足 schema：请求带 `outputSchema` 时在 prompt 追加"只返回 JSON"，解析后用本地 JSON Schema 子集校验，成功则 `result.structured = value`；失败返回 `stopReason: 'error'` + diagnostic（seam 明确允许"请求了 schema 也不保证 structured"）。

实现：provider 广告 `outputSchema: true`；校验器在 `lib/structured.js`——宿主有 `@deepseek-ai/dsh-tools` 时优先用它的 `validateJsonSchemaValue`（覆盖 `const` / `additionalProperties` / `oneOf` 等），并用 `assertSupportedJsonSchema` 做门禁：schema 超出 dsh 可表示子集（如嵌套 `type` 数组）时整段回落本地子集（`type` 含数组 / `required` / `properties` / `items` / `enum`）；`lib/run.js` 与 provider 共用同一实现。

收益：
- 原生子代理工具（`opencode_subagent_n100`）本身**没有** `outputSchema` 参数（工具层不传），所以这条路主要服务**编程调用方**；
- **workflow 的 `agent(prompt, {schema})` 需要它**：provider 广告 `outputSchema: true` 后，workflow 脚本就能要求远端子代理返回结构化 JSON（否则 start 前被 seam 拒绝）。
代码点：`lib/provider.js`（start 前判定 + 结束解析校验）、`lib/structured.js`（校验器）。

### 3.2 `stopReason` 保真：**已实现（0.3.0；2.2.1 收紧为白名单）**

opencode v2 的 assistant 消息带 `finish?: stop|length|tool-calls|content-filter|error|unknown`
与 `rawFinish?: string`（2.4.2 起 `finish` 可选、`rawFinish` 保留 adapter 的原始原因）。映射是
**白名单**——只有明确的正常完成才算 `completed`，其余轮次（含 unknown/缺失）一律非 completed，
因此自动已读不会清掉它们的 unread：

| opencode | dsh stopReason | 标记已读 |
|---|---|---|
| `stop` / `tool-calls` | `completed` | 是 |
| `length` | `max-tokens` | 否 |
| `content-filter` / `safety` | `refusal` | 否 |
| `error` / execution.failed | `error` | 否 |
| `unknown`（或缺失且 `rawFinish` 不可识别） | `error`（诊断带 `finish=unknown` / `finish=raw:<值>`） | 否 |
| 用户中断 | `aborted` | 否 |
| assistant 读不到（本地传输/解析失败） | `error`（合成 `finish:'unreadable'`，诊断 `assistant unreadable: …`） | 否 |

`finish` 缺失时先按 `rawFinish` 归一化（`end_turn`/`stop_sequence`/`eos` → `stop`，
`tool_use`/`tool_call`/`function_call` → `tool-calls`，`max_tokens` → `length`，
`safety`/`recitation` → `content-filter`）；无法识别的 raw 才按 unknown 处理。显式 `finish`
优先于 `rawFinish`。

收益：dsh 工具层可以把 `max-tokens/refusal` 映射成更准确的 `isError` 与结算摘要；被拦截/未知
结束不会被误标为已读。
实现：`lib/delegate.js`（`extractAssistant` 保留 `finish`/`rawFinish`/`error`，`normalizeFinish`
归一化，`isNormalFinish`/`isCompletedOutcome` 白名单，`unreadableAssistant` 兜底）、
`lib/provider.js`（`stopReasonFor`、`turnDiagnostic`），测试见 `test/provider.test.js` /
`test/completion.test.js`。

### 3.3 `agentOptions` / 模型选择：**有条件可做**

seam 的 `agentOptions = {provider, model, reasoningEffort, maxTokens}`，来源是 dsh 的 LLM 路由（`list_subagent_models` 列出的是 dsh provider/model）。opencode 的模型是 `{providerID, id, variant}`，两套目录**不同名**。

可行方案：插件配置加一张映射表（如 `subagentModelMap: {"qwen-token-plan-cn/deepseek-v4.1-flash": {providerID:"alibaba-token-plan-cn", id:"deepseek-v4.1-flash-1017", variant:"high"}}`），`agentOptions: true` 后工具层自动出现模型选择；`reasoningEffort` 映射到 opencode 的 `variant`；`maxTokens` 无对应 → 在 `start` 里**明确拒绝**（诚实失败），而不是忽略。
收益场景：
- per-provider 工具出现 `model`/`reasoning_effort` 参数（工具行需 `modelSelection: true`）；
- **workflow 的 `agent(prompt, {provider, model})` 需要它**（否则 start 前被拒绝）。
代价：需要维护映射表、文档化；不配置时退回 server 默认 agent/model（现状）。

### 3.4 `agentPreset` / `depthLimit`：**保持 false（做不到）**

`agentPreset` 是 dsh 的 agent 预设（system prompt/工具/权限组合），远端 opencode 没有对应概念；`depthLimit` 是 dsh 对子代理递归深度的强制预算，远端无法执行（工具行继续用 `provider-managed`）。

### 3.5 续聊 / `send_message` steer：**seam 不支持（正确保持 start-only）**

服务层 `deliverToMember` 对非本地激活调用 `requireLocalActivation` → 外部子代理无法接收后续消息；工具描述也明确"does not accept follow-up messages"。
替代：本插件的 `opencode_prompt(session=…)` 可在 seam 之外续聊（远端会话跨 dsh 回合存活），`opencode_progress` 看进度。

### 3.6 agent-team teammate：**不可行**

`dsh-agent-team` 只认 `mode === "continuable"` 的本地子代理（`listDescendants` 过滤），外部后端进不了 team。需要"队友"能力时只能选本地 provider（spawn/fork）。

### 3.7 生命周期事件：**已用委派台账替代（1.4.0）**

`subagent/start` / `subagent/end` 带 `runId/provider/parentSessionId/id/local/stopReason/lastAssistantMessage`。插件没有订阅它，而是在两条委派路径（原生 provider、`opencode_delegate`）直接记账到 `lib/ledger.js`：每次 run 一行（含结算后的历史、模型、失败身份、tokens/成本、父会话），读取入口为 `opencode_delegations` / `GET /api/opencode-client/delegations` / 设置页卡片。跨层「子代理树」聚合仍未做——台账只记直接的父会话 id。

### 3.8 命名 / 树：**dsh 侧自动，插件只需配合**

dsh 会给每个子代理分配 `name`（`agent-N` 或命名路径）并维护 tree；插件侧目前用 session title（`dsh subagent: <label> · <任务摘要>`）对应：`request.label` 与提示词首行摘要都写进远端会话 title（1.2.1 起 label 未包含任务时追加摘要，避免同一工具行的子会话重名），结算通知里带 session id。无需改 seam。

### 3.9 interrupt：**已覆盖**

dsh 的 `interrupt(user|ancestor)` 最终走 `dispose`/`signal`；插件 `dispose` 里已 abort + 远端 `interrupt`。可增强：把远端 `{interrupted:false}`（本来空闲）如实回报为"已结束"，而不是当成取消。

### 3.10 `delivery: parent|caller`：插件不参与

由工具层固定为 `parent`（父会话收结算通知）。若将来需要"静默调用"（不打扰父会话），只能自建工具或等工具层暴露配置。

---

## 4. 升级建议

| 优先级 | 内容 | 代码点 | 风险 |
|---|---|---|---|
| **P1（0.3.0，已完成；2.2.1 收紧为白名单，见 §3.2）** | `stopReason` 保真映射（`finish=length→max-tokens`、`content-filter/safety→refusal`、`error→error`，只有 `stop`/`tool-calls` 算 `completed`） | `lib/delegate.js`、`lib/provider.js` | 低：纯本地映射 |
| **P2（1.4.0，已完成一半）** | ✅ `outputSchema: true` + 结构化校验（打通 workflow 的 `agent(...,{schema})`）；⬜ `subagentModelMap` + `agentOptions: true` + 工具行 `modelSelection: true`（打通 `agent(...,{provider,model})`）；`maxTokens` 明确拒绝 | `lib/config.js`、`lib/provider.js`、`lib/structured.js`、profile 配置 | 中：需维护映射；schema 不满足按 seam 语义返回 error |
| **P3（0.3.0，已完成）** | `opencode-auto` 路由 provider：directory → sticky → least-busy → round-robin，start 失败换台；工具行 `opencode_subagent_auto` | `lib/routing.js`、`lib/provider.js`、`lib/index.js`、`test/routing.test.js` | 中：多 server 时默认开启；续聊不路由 |
| **P2.5（配置级，无代码）** | 把 `workflow-ptc.provider` 切到 `opencode-<id>`（或 `opencode-auto`），让 workflow 编排跑在远端 opencode | profile patch（agent 工具组内嵌套条目） | 中高：远端并发/成本/延迟、cwd 映射需确认 |
| **P3（1.4.0，已完成）** | 远端 run 的历史与结算视图：委派台账（不订阅事件，两条委派路径直接记账） | `lib/ledger.js`、`lib/routes.js`、`lib/client.js` | 低 |
| **不做** | `prepareContinuable`、`agentPreset`、`depthLimit`、team teammate、外部 `send_message` | — | seam 语义不支持 |

验证方式：`test/provider.test.js`（假 server 驱动 prompt/完成/abort，断言 `result.output/structured/stopReason/dispose` 幂等）；真机用 `opencode_subagent_n100` + 一个"故意超 token/结构化 JSON"的任务做 e2e。

---

## 4.1 0.3.0 真机验证（server-a + server-b，OpenCode 2.3.0）

```text
1) cwd=/tmp          -> server-a  completed "ok"   (directory policy: server-a.directory=/tmp)
2) cwd=/home/user    -> server-b   completed "ok"   (directory policy: server-b.directory=/home/user)
3) round-robin(4)     -> server-a | server-b | server-a | server-b
4) failover           -> broken(127.0.0.1:1) failed, routed -> server-a completed
5) missing dir        -> error: "opencode: server-b cannot see directory /home/user/nope-dir
                         (LocationNotFoundError); configure pathMap ..."
```

## 5. 历史验证记录（0.2.1-rc.2 时期）

```text
name: opencode-server-a capabilities: {"agentOptions":false,"agentPreset":false,"outputSchema":false,"depthLimit":false}
run id: ses_e5047ca1cffe7bw1... | activeRuns.agent is parent: true
result: {"stopReason":"completed","text":"provider-ok"}
dispose idempotent: true

abort path (task runs sleep 120):
started: ses_e5047bbedffePCUY... | dispose+result took 0.0s | stopReason: aborted
```

## 异步派遣工具（`opencode_delegate`）

插件自己的 `opencode_delegate` 不依赖 profile 里的 `@deepseek-ai/dsh-tool-subagent` 工具行，而是直接
调用 `ctx.subagents.startActivation({ provider: 'opencode-<server>', label, prompt, parent, signal,
delivery: 'parent' })`，因此 provider 可以**按调用选择**（`server` 参数）：一个工具服务任意多台远端，
既不需要自动路由，也不需要每台一行工具行。

- 工具在 activation 发布后立即返回一段文本（含子代理名、远端会话 id 与 Web UI 深链；不是结构化对象），
  `childId` 就是远端会话 id；子代理树、catalog
  （`mode: external`）、完成通知与空闲父级唤醒都由 dsh 运行时负责；
- 外部后端一次性：不支持 `send_message`/冷恢复；`schema`（→ `outputSchema`）与远端
  `agent`/`model`/`title`（→ `opencodeSelection`）自 1.4.1 起由异步路径支持；**附件在异步路径不支持：把文件放进
  远端工作区（1.5.0 的阻塞工具已于 2.0.0 移除）**；之后可用 `opencode_prompt(session=)` 继续远端会话；
- 能力协商沿用 provider 声明：`outputSchema: true`，`agentOptions`/`agentPreset`/`depthLimit` 为
  false；超出声明能力的请求会被运行时以 `UNSUPPORTED_CAPABILITY` 拒绝。
- **外部子代理在 dsh 子智能体列表里不可点击**：catalog 条目 `mode: 'external'`、没有本地 dsh 会话，
  `dsh-client-ui-subagent` 对这类行直接 `if (external) return` 且 `aria-disabled`。因此 `opencode_delegate`
  的立即返回和（默认开启的）完成通知里都带 OpenCode Web UI 深链
  `/server/<base64url(base)>/session/<id>`（v1 形状 `/session/<id>` 会 "Unrecognised route!"），
  用插件配置 `sessionLink: false` 可关掉通知里那行 provenance；插件看板卡片仍是可点击的保底入口。

[![](https://img.shields.io/badge/powered_by_dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

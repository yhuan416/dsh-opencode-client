# TODO / Roadmap — dsh-opencode-client

> dsh 作为 OpenCode server 的客户端：会话列表/读取/继续、委派、原生 subagent、SSE 实时、多 server 聚合。
>
> **定位（一核两轨）**：`core`（传输/版本探测/错误可见/会话模型/事件流）永不回归；
> **轨道 A `[observe]`**（给人看：看板、注意力、成本）｜**轨道 B `[delegate]`**（给 agent 用：工具面 + provider）。
> 新条目必须答得出「属于 core / observe / delegate 哪一轨，服务哪个目标」，答不出 → §4 不做。
>
> **当前版本 `1.4.0`**（npm 主通道，`v*` tag 触发 OIDC 发布）· 本文档更新于 2026-11-30。
> 本文只放**还没做**的；已完成能力见 README / CHANGELOG，架构见 ARCHITECTURE.md。
>
> 维护约定：每版发版后把做完的从 §1/§2 移出（细节进 CHANGELOG，§7 只留一行）；条目要带验收标准。

## 1. 下一批（按优先级，可直接开工）

### 1.1 `[delegate]` 可编排 —— 目标 v1.4.0（台账与失败原因已落地）

目标：远端 agent 作为 dsh 子代理**可编排、可归因**。

- [x] **委派台账**：两条委派路径各记一行（server / 任务 / 目录 / 耗时 / 状态 / 失败原因，
      建会话就失败也留痕）；`GET /api/opencode-client/delegations` + `opencode_delegations` +
      设置页卡片。进程内 200 行，不落盘（远端会话本身就是持久记录）
- [x] **失败原因可见**：`execution.failed` 的 `{name,message,data}` → 错误对象的
      `opencodeName` / `code` / `data`，台账带 `errorName` / `errorCode`；结构化校验补
      `type` / `required` / `properties` / `items` / `enum`
- [x] **单次 run 的 tokens / 成本**：SSE 累加 `step.ended` 的 `{tokens, cost}`，台账按 run 差值记账
      （未报价模型显示 `unpriced` 而不是 `$0`）
- [x] **父子委派关系**：行上记录 `parent`（provider 取 `request.parent.id`、工具取
      `exec.agent.id`——dsh `Agent` 的身份就是 `id`）；跨层扇出的完整树聚合仍未做
- [x] **`outputSchema` 能力**：provider 广告 `outputSchema: true`，schema 走 prompt 约束 + 本地校验，
      成功返回 `SubagentResult.structured`
- [ ] **`agentOptions` 能力**：`subagentModelMap` → workflow 的 `agent(...,{provider,model})`；
      `maxTokens` 明确拒绝（需要先确认模型映射与远端 provider/model 的对应关系）
- [ ] **workflow 扇出切远端**（配置级，无代码）：`workflow-ptc.provider` 从 `spawn` 改为
      `opencode-<id>` / `opencode-auto`；先量化远端并发、延迟与成本，再决定是否默认开

验收：workflow 扇出跑在远端 OpenCode 且结构化出参可靠；台账能回答「这次花了多少、为什么失败」。

### 1.2 `[delegate]` 可纠偏与安全 —— 候选 v1.4（约 4–6 天）

> 这四项都是 OpenCode 2.4 的原生端点（`session/{id}/inbox`、`revert/stage|commit`、`worktree`、
> `context`），工作量在安全语义与映射，不在协议。

- [x] `opencode_prompt` 支持 `delivery: steer|queue`；新工具 `opencode_inbox`（列出 / 改投递 / 取消）
      —— 走原生 `session.inbox.{list,update,cancel}` 与 prompt body 的 `delivery`（`resume` 为 helper 能力，
      工具未暴露：`resume:false` 的「只入队不唤醒」语义与 `wait` 组合较绕，留待需要时再开）
- [ ] `opencode_prompt` fire-and-forget 返回 inbox id（现在要再 `opencode_inbox(action=list)` 才知道 id，
      取消/改投递多一次往返；需要扩展 `sendSessionMessage` 的返回形状，`delivery=steer|queue` 时才有 id）
- [ ] `opencode_session_context`（或 `session_info` 扩展）：读模型实际上下文占用
- [ ] `opencode_revert` 检查点：`stage` 预览 → dsh 审批卡 → `commit` / `discard`（`revert` 高风险，
      `unrevert` 一并设计）
- [ ] `opencode_worktree`：create/list/remove；委派会话建在独立 worktree，完成后 `git_diff` 验收
- [ ] 委派路径默认带「改动预览」进审批卡

验收：跑偏能 steer、能撤回；误操作可回滚；主工作区不被直改。

### 1.3 `[observe]` 收尾小项（随下一次发版带走，不必单独排期）

- [ ] `npm run check` 补 `lib/swr.js` / 客户端 scheduler / board store 的单测
- [ ] `scripts/e2e-live.mjs` 补「预热后冷加载命中缓存（stale / miss 分层）」断言
- [ ] 把 1.1.x 批次的真机数值写进
      [design doc](docs/plans/2026-11-28-opencode-observe-performance-design.md) §6
      （看板暖 <300ms、7 天卡 <800ms、热力 <1s、skills 不阻塞）
- [ ] 设置页是否改为复用客户端 board store（去掉自己的 15s 轮询）——量一下收益再决定
- [ ] `opencode_children` 补 `mode`（`outcome` / `model` 已随 `summarizeSession` 带出）
- [ ] 可选：`?timing=1` 调试字段（SWR 响应已带 `at` / `stale`，可能永远不需要）
- [ ] 候选：board 改 SSE 事件驱动 + 兜底轮询（先量当前 5s 轮询的实际成本）

## 2. HTTP 面决策（已裁，见 §2.1）

### 2.1 已执行（2026-12-01）：裁剪 + 归档（2.1.0）

**决定**：HTTP 面只保留客户端（观测台 + 设置页）真正调用的路由；其余从 `lib/routes.js` 与发布包删除，
§7 归档一行一条。后续有真实调用方再按需实现，不再把「工具能力的第二份 HTTP 副本」随包发布。
**执行（2026-12-01）**：`lib/routes.js` 由 43 条减到 15 条（删除 28 条）；`/list` 因在
COMPATIBILITY「Covered by the 1.x compatibility promise」内**保留，随 3.0.0 再评估**。
`test/route-session.test.js` 随已删路由移除，`test/list-route.test.js` 从 route 边界锁定
`/list` 响应形状，其余测试只保留仍测保留路由的部分；CHANGELOG 记入 2.1.0（unreleased），
分支 `chore/2.1.0-trim-http`。工具面能力不变。
保留（客户端在用 + 1.x promise）：`/about`、`/board`、`/delegations`、`/insights`、`/insights/activity`、`/insights/skills`、`/list`、`/probe`、`/seen`、`/servers`、`/servers/remove`、`/servers/update`、`/sse/retry`、`/upgrade`、`/usage`。删除（无客户端调用方，共 28 条）：`/sessions`、`/messages`、`/fork`、`/summarize`、`/init`、`/children`、`/shell`、`/git/status`、`/git/diff`、`/file`、`/find`、`/models`、`/commands`、`/skills`、`/tools`、`/references`、`/command`、`/agents`、`/session-info`、`/share`、`/events`、`/status`、`/prompt`、`/abort`、`/search`、`/mcp`、`/progress`、`/session`。

### 2.2 其他待裁

- **版本矩阵**：目前实测只有 OpenCode 2.4.2（2.3.0 有历史记录）。要不要做 2.3/2.4 双向 e2e +
  按 `/api/info` 版本跑的 nightly 契约测试？发到 npm 后用户版本会更分散。
- **routing 的 per-server `directory`**：是否进 subagent 模板默认值。
- **workflow backend 是否默认开**：会显著放大远端调用与成本（与 §1.1 一起决定）。

## 3. 上游阻塞 / 依赖宿主（我们自己推不动）

| 项 | 现状 |
|---|---|
| 结构化输出 `format` | 上游 bug；现用 prompt 约束 + 本地校验，等修复后恢复真 format |
| `experimental.policies` | 只在 2.x 生效 |
| `backgroundSubagents` | 部分构建仍为 `false` |
| v2 Web UI iframe 免登录 | 需要 dsh 宿主侧注入 Basic auth 的同源代理；现在要在嵌入的 UI 里手动登录 |
| v2 的 share / todo / tool-ids / text-search | 无 v2 端点，插件明确报错；替代方案（外部存储 / shell 近似）价值未论证 |
| `POST /api/session/{id}/wait` | 部分 2.x 构建返回 503，已由 SSE 等待替代 |

## 4. 明确不做（边界，要做先改定位）

| 项 | 为什么不做 |
|---|---|
| 替远端改配置（agents / models / providers / MCP / plugins / credentials / policies） | 管理实例 ≠ 观测或委派；高风险且与定位无关 |
| 聊天页 / 聚合工作台 / LLM 桥接 | 0.6.0 已排除；会话内交互交给 OpenCode 自己的 TUI/Web |
| PTY 终端（`pty` / `persistent-pty`） | 需要 WebSocket 交互；`opencode_shell` 已覆盖确定性命令 |
| 会话 part 编辑 / 删除 | 低频，且可用「重开 / 分叉」绕过 |
| saved permissions 查看 / 删除、读远端 `GET /config` 的 permission | 本地审批卡 + 档位已覆盖，属低频诊断 |
| `export` / `import` / `move` / `migration` 诊断 | 会话运维交给 OpenCode 自己演进 |
| 调度桥（远端 `experimental.schedules`） | 无人值守委派收益/风险未论证；要做先给「可见、可暂停」设计 |
| 反向 MCP / `client-mcp` / `rpc` | 与本定位无关 |
| 预算 / 成本护栏 | 订阅与未报价模型 `cost=0` 会让阈值失真；7/30 天洞察已能看成本 |
| 提醒策略（静默时段 / 去重窗口 / 按 server 静音 / 铃铛菜单） | 现有 toast + badge 够用，等真觉得吵再上 |
| 观察台打磨（未读批量、7 日趋势、徽标口径、看板密度） | 当前够用，先不加交互复杂度 |
| 观测台逐组件 memo 拆分 | 实测挂载 55ms、空转 0 条长任务，拆分收益不足（1.1.1 批次结论） |
| 滚动帧间隔继续优化（20–60ms） | trace 归因在 GPU 合成/光栅化侧，插件侧收益递减（1.1.1 批次结论） |
| TUI 控制、IDE/Web 替代客户端、GitHub/GitLab CI 集成、ACP | 方向不同 |
| 多 server 服务端联邦 | OpenCode server 不支持，只能客户端聚合（已这么做） |

## 5. 每版固定动作

- **发布**：bump `package.json` + `package-lock.json` → CHANGELOG 定稿（release 节带日期）→ PR 合并 →
  打 `v<version>` tag 并推 → `publish.yml` 走 OIDC 发布（带 provenance）。tag 与版本不一致会被门禁拦下。
- **门禁**：`npm run check`（`node --check` → 客户端/观测断言 → 清单门禁 → 179 项测试）；CI 跑同一条。
- **文档同步**：README 两版 / `COMPATIBILITY.md` / `ARCHITECTURE.zh.md` / `docs/TOOLS.zh.md` / CHANGELOG
  / 本文件（做完的移出）。
- **真机验证**（仅 OpenCode 2.x）：board 与 insights 数据对得上 stats；委派 + `git_diff` 闭环；
  权限/提问桥接正常。
- **市场侧**：描述改动才需要上游 PR（`awesome-dsh-plugin`）；截图只改仓库内 `screenshots.json`，
  下一次夜间构建自动生效。
- **永不支持**（seam/上游限制）：`opencode_share`、`opencode_tools`、agent-team teammate、
  外部 `send_message` / `prepareContinuable`。

## 6. 决策记录（append-only）

- **阻塞/异步分工（1.5.0，A5）**：`opencode_subagent` + `POST /delegate` 是 1.x 的同步等待路径；**2.0 已删除**，`opencode_delegate`（异步激活）是唯一默认入口。
  只有 seam 补齐 `attachments` / `agent+model` 选择后才重新评估收敛；**2.0 已执行**：阻塞路径删除，附件功能按 #101 决策接受缺口并写入 COMPATIBILITY。

- **只支持 OpenCode 2（1.0.0，2026-11-27）**：传输层探测到 v1 直接 `opencode.v1_unsupported`；
  13 个 lib 文件的 v1 死分支已清。
- **语义跟随上游**：prompt 为 `{text,files}`、agent/model 走会话状态、完成看 `session.execution.*`、
  权限 `decision`、提问变表单、shell 异步；没有 v1→v2 翻译 shim。
- **传输统一走 `@opencode/client`**：`oc-client.js` 每台 server 缓存一个实例；SSE 走
  `client.event.subscribe`（2.1.0 Phase 2）。尚未 SDK 化的裸 HTTP：v1 `/global/health` 诊断兜底、
  per-session permission/form 回退里的 parse-first 补读（仅旧构建裸数组 / 非 JSON 时触发）、
  `scripts/e2e-live.mjs` 的 `/config/providers`。
- **探测/统计 SDK 化（2.1.0 Phase 1，2026-12-01）**：启动探测改 `client.server.info()`（`http.js`
  内自建最小实例，避免 import `oc-client.js` 造成 `requireV2` 循环与自等待；用公开 `fetch` 钩子记录状态码
  并按状态映射原有诊断，且**不跟随重定向**、先解析 JSON 再看 content-type、8 MiB 上限），统计改
  `client.experimental.session.stats`，活跃状态确认 `client.session.active()`；探测缓存/瞬态负缓存/
  错误码语义不变。
- **SSE 传输 SDK 化（2.1.0 Phase 2，2026-12-01）**：`lib/sse.js` 的手写 `GET /api/event` 帧解析 +
  重连循环 → `client.event.subscribe({signal})` 的 AsyncIterable。**SDK 不自动重连**（实测服务端侧
  断流后迭代以 `ClientError(Transport)` 结束），supervisor 仍是插件的：health 状态、退避/放弃/
  `retry()`/`dispose()`、心跳 40s 与连接 10s 看门狗、`subscribeIdle`、事件归一化输出全部不变。
  SDK 默认行为弱于旧实现的两处用公开 `ClientOptions.fetch` 钩子补回：①单帧 >16 MiB 会被 SDK
  `SseEventTooLarge` 终止整条订阅 → 钩子在 body 层整帧丢弃（保留 `droppedFrames` 计数，并把完整
  超限帧也纳入；`skipping` 只用于无终止符续帧）；
  ②401 的 SDK 声明错误不带 status → 钩子记录 status/content-type，沿用 `unauthorized`/`not-found`/
  `http-NNN`/`bad-content-type` 诊断。**接受的语义变化**：坏 JSON 帧「跳过」→「重连」；
  `types` 过滤不用（实测纯客户端过滤、不省带宽；board/observation 要全集）。证据：
  `docs/plans/2026-12-01-sdk-phase2-event-subscribe-spike.md`。同轮 `/probe` 去掉第二次手写 `/info`
  （版本由探测结果 `detail` 带出），per-session permission/form 回退改用 `client.permission.list` /
  `client.session.form.list`（全局列表缺失时的回退语义不变）。
- **上游 client 锁版本**：`@opencode/client` 固定精确版本（现 `2.4.2`），插件版本独立；只在遇到
  兼容性问题或需要新端点时升级，每次升级单独 PR + `npm run check` + 真机 e2e + 更新 COMPATIBILITY。
  门禁禁止 `^` / `~` / `*`。
- **结构化输出暂用 prompt 约束**：上游 format bug；本地校验 required 字段。
- **多 server 客户端聚合**：server 无联邦 API。
- **权限默认 `ask`**：工具发起的委派走 dsh 审批卡；无 agent 的 HTTP 调用回落到 allow。
- **原生 subagent 一次性、远端会话可续**：外部 provider 无法实现 `prepareContinuable`；续用通过
  `opencode_prompt(session=)（2.0 起唯一入口）`（任务级）或 `opencode_prompt`（消息级）。
- **直接操作 vs 委派**：确定性操作走 shell/read/git 等直连工具；开放式任务才走远端 agent。
- **发布方式（1.2.0，2026-11-28）**：npm 主通道（`publishConfig` + `prepublishOnly` 门禁 + tag 触发
  `publish.yml`，OIDC + provenance），git / 本地 checkout 作开发通道。推翻了 1.0.0 的 git-only 定稿，
  原因见 CHANGELOG 1.1.3 / 1.2.0。
- **不做预算是刻意的**：`cost=0` 的模型会让阈值失真，观测已覆盖成本可见（2026-11-27）。
- **SSE 健康看当前状态（1.2.1，2026-11-30）**：对外信号是 `state`（connecting|open|reconnecting|failed）
  + `lastError`，终身 `connects`/`attempts` 只作诊断；200 后存活不足 3 s 算失败，连续失败到阈值进
  `failed` 终态并给原因，设置页可手动重试（`POST /api/opencode-client/sse/retry`）。原因：终身计数被
  UI 当告警会永久钉住；「200 后立刻断开」的假健康重连会掩盖真实故障、计数每 1.5 s 涨一次。
- **异步派遣对接 subagent provider seam（1.3.0）**：新增 `opencode_delegate`，按调用选
  `provider: opencode-<server>` 并调 `ctx.subagents.startActivation(delivery: 'parent')`，完成通知/
  空闲唤醒/子代理树交给 dsh；单工具、无自动路由、无每台工具行。jobs seam 留给长命令/构建类
  （未来 `opencode_shell` 的后台模式），两者语义不同不互相替代。
- **委派会话标题从任务派生（1.2.1，2026-11-30）**：`dsh delegate: <任务首行摘要>`（`title=` 可覆盖），
  原生 provider 用 `<label> · <摘要>`（label 已含任务时不重复）。原因：固定标题让并行派遣与历史会话
  无法区分，按标题搜索也找不到。

## 7. 归档（已完成，一行一条；细节见 CHANGELOG）

- **版本线**：`0.2.0` v2 端到端 → `0.6.0` 观测台 v0 → `0.7.x` 用量/未读/清单门禁 → `0.8.0` 观测可信度
  → `0.9.0` 洞察与活跃度 → `1.0.0` 删除 v1、传输迁移 → `1.1.0` 版本/更新检查 → `1.1.1` 观测台性能
  （统一调度 / SWR + 预热 / board store）→ `1.1.2` 卡片系统 / 远端可编辑 / 权限诊断 →
  `1.1.3` npm 主通道 → `1.1.4` OIDC + provenance → `1.2.0` 文档与仓库对齐、脱敏 →
  `1.2.1` 重连告警语义 + 委派会话标题。
- **已废弃**：插件页远端会话聊天（2026-11-26 定位收敛，决策记录见
  [docs/chat-ui-proposal.md](docs/chat-ui-proposal.md)）。
- **历史残项已清**：v1 删除、client 迁移、`opencode_children` 的 `outcome`/`model`、
  `opencode_messages` 的 `include`（由 `type=` 覆盖）、`read_file` 截断提示。
- **文档重整**：2026-11-28 把原 §0.1–§8、§11 的完成清单从本文件移出（内容已在 CHANGELOG 与 git 历史里），
  本文件只保留未完成项、待裁决策与边界。

- 1.5.0：删除 `opencode_share` / `opencode_tools`（OpenCode 2 无端点），工具数 31→29
- 1.5.0：client bundle 的 scheduler timer / visibilitychange / `<style>` 由 `apply()` 返回的 fiber disposer 清理
- 1.5.0：删除重复的 `insightBarsSkeleton` / `insightActivitySkeleton` 声明（保留精确网格版）
- 1.5.0：skills 扫描被新筛选取代后不再把 loading 置 false（消除假空态）
- 1.5.0：README 两版 UI 描述对齐（面板内视图 + 返回/↗）
- 2.0.0：删除阻塞派发链路（`opencode_subagent`、`/delegate`、`lib/run.js`），工具数 29→28
- 2.1.0：裁剪 28 条工具镜像 HTTP 路由（保留 15 条；`/list` 因 1.x 兼容承诺留到 3.0.0）

## 8. 修复清单（2026-11-30 master review，按严重度）

来源：对 `58f8a51`（v1.3.0）master 的完整 review（4 路并行审查 + 逐条复核）。已修：1.3.1 修掉 `https://` 静默降级、raw 断流不 settle、raw 无绝对超时/体积上限、SSE 只认 LF-LF；
1.4.0 修掉看板假 idle（`collectStatus` 吞失败）、`/usage` 缓存键与 SWR 无界增长、阻塞委派超时不中止远端；
**发版前评审**又修掉：SSE 大帧误伤（上限对齐 16 MiB 且只丢帧不拆流）、`title=` / board 健康行合并回退、
阻塞委派 `finish=error` 记成成功、`outputSchema` 校验改用 dsh `validateJsonSchemaValue`、
`/probe` 假成功、provider `error` 无 diagnostic、`dsh-tools` 解析失败无告警；
**2.1.0（SDK Phase 2）** 把 SSE wire、`/probe` 二次 `/info`、per-session pending 回退收进
`@opencode/client`（见 §6），并保留/替代了原有的帧上限、健康语义与全部 sse/board 测试。
以下**尚未修**，按严重度排列，每条带验收标准。


### P3

- [ ] **HTTP 路由的 `findServer` 仍静默回落第一台**（`lib/routes.js:78`；handler 依赖该行为）。
  验收：要么与工具层统一为显式拒绝，要么在文档里写明 HTTP 面的回落契约。
- [ ] **`opencode_board` 过滤后计数仍是全局值**（unseenCount/idleCount/live/health）：行按 server 过滤、
  标题计数不跟随。验收：过滤后计数只统计选中 server（或标题标注「全局」）。
- [ ] **`opencode_delegate` 自带 `pickServer`**，与 `lib/server-select.js` 语义相同但文案不同
  （空列表时 `configured: ` vs `configured: (none)`）。验收：复用 selectServer，避免后续漂移。
- [ ] **wait lock 只覆盖 `asyncPrompt`**：`runCommand` / `initSession` / `syncPrompt` 直接调 `waitAssistant`，
  仍可与它并发等待同一 session。验收：把锁下沉到 `waitAssistant`，并处理「prompt 已发出但锁获取失败」的回滚。
- [ ] **SSE completion 事件不校验 baseline**：迟到的上一轮 `failed`/`interrupted` 事件可能结算本轮。
  验收：事件带 turn/message 标识后再结算（依赖上游协议或本地 turn id 关联）。
- [ ] **`collectServer` / `collectStats` single-flight 不合并 signal**：带 signal 的一方 abort 会让共享
  promise 的并发调用方一起失败（abort 结果不写缓存，但调用方会看到失败）。验收：per-caller signal 或
  refcount 设计。
- [ ] **`prepareTurn` 的 agent/model 切换非原子**：agent 成功、model 失败会留下已切换状态。
  验收：先校验/后切换，或失败时回滚 agent。
- [ ] **看板骨架未给委派台账预留高度**：数据落地时台账区块会把下面的卡片顶一下。
  验收：`boardSkeleton` 为台账区块预留一个固定高度或用其骨架行。
- [ ] **同 session 并发委派重复计费**：台账按"会话在 attach→settle 的差值"记账，同一会话上重叠的两个 run
  无法区分（`trackRun` 不拒绝第二个），cost/tokens 会翻倍；建议同会话串行化或在工具描述里写明。
- [ ] **看板页的次级请求仍是静默失败**：`/usage`（7 天）、`/insights`、`/insights/skills`、
  `/insights/activity`、`/upgrade` 仍用 `.catch(function () {})`，失败时用量/服务卡与洞察面板停在骨架或空态。
  本批只修了 `/board` 与设置页的四个块（#96）；验收：任一请求失败时对应面板显示失败态 + 重试。
- [ ] **SSE 的 `parseFailures` 是生命周期计数，不是滑动窗口**：长命流偶发坏帧会一直累计，长期健康后
  也可能攒到 `maxAttempts` 进入 `gave-up`（healthy 只重置通用 `attempts`）；且该计数没有在 `/board`
  暴露，现场排障只看得到 `gave-up` 与最后一条 parse error。验收：改为时间窗口/连续失败计数并在长期
  健康后重置（或滑动窗口），并把 `parseFailures` 与最后一次 parse error 带进 `/board` 的 sse 健康行。

# TODO / Roadmap — dsh-opencode-client

> dsh 作为 OpenCode server 的客户端：会话列表/读取/继续、委派、原生 subagent、SSE 实时、多 server 聚合。
>
> **定位（一核两轨）**：`core`（传输/版本探测/错误可见/会话模型/事件流）永不回归；
> **轨道 A `[observe]`**（给人看：看板、注意力、成本）｜**轨道 B `[delegate]`**（给 agent 用：工具面 + provider）。
> 新条目必须答得出「属于 core / observe / delegate 哪一轨，服务哪个目标」，答不出 → §6 不做。
>
> **当前版本 `2.3.2`**（2026-12-02，npm 主通道，`v*` tag 触发 OIDC 发布）· 本文档更新于 2026-12-03。
> 本文只放**还没做**的；已完成能力见 README / CHANGELOG，架构见 ARCHITECTURE.md。

> **维护约定**（每版执行，不单独排期）：
>
> - **发版**：bump `package.json` + `package-lock.json` → CHANGELOG 定稿（release 节带日期）→ PR 合并 →
>   打 `v<version>` tag 并推 → `publish.yml` 走 OIDC 发布（带 provenance）。tag 与版本不一致会被门禁拦下。
> - **门禁**：`npm run check`（`node --check` → 客户端/观测断言 → 清单门禁 → 离线测试套件）；
>   测试数以实际输出为准（不写死，避免再次漂移）。CI 跑同一条。
> - **文档同步**：README 两版 / `COMPATIBILITY.md` / `ARCHITECTURE.zh.md` / `docs/TOOLS.zh.md` / CHANGELOG / 本文件。
> - **真机验证**（仅 OpenCode 2.x）：board 与 insights 数据对得上 stats；委派 + `git_diff` 闭环；
>   权限/提问桥接正常。
> - **市场侧**：描述改动才需要上游 PR（`awesome-dsh-plugin`）；截图只改仓库内 `screenshots.json`，
>   下一次夜间构建自动生效。
> - **永不支持**（seam/上游限制）：`opencode_share`、`opencode_tools`、agent-team teammate、
>   外部 `send_message` / `prepareContinuable`。
> - **归档约定**：每版把做完的移入 §9（一行一条，细节进 CHANGELOG）；重排/压缩时未完成项不得丢失，
>   保留可检索关键词（函数名 / 配置名 / 路由名）。

## 0. 当前阶段：2.3.0 发布后进入「使用观察期」（2–4 周）

2.3.0 刚发布，先不开新功能；用真实使用回答「哪些路线图条目值得做」。观察期只做三类：

- ① 已发布版本回归 / 崩溃 hotfix（尤其是看板分页聚合、归档与账本、未读/自动已读行为）；
- ② 若决定启用 `delegate.autoArchiveAfterHours`，先做 §1 的 2.3.1 硬化（修复前不要用于生产）；
- ③ 仓库卫生（里程碑 / 分支 / 文档）。

期间收集（决定后续排期的证据）：

- 看板与会话列表体验：500 / 1000 / 1500 规模下的加载、滚动与截断提示是否够用；
- 委派频率与成本：每天多少次、并发、远端延迟、单次 run 成本；
- 未读 / 自动已读行为是否符合预期；
- 用户侧 OpenCode 版本分布（决定 §2 版本矩阵的优先级）；
- 想改但缺的能力（先归 core / observe / delegate 哪一轨，答不出 → §6 不做）。

**重开功能开发的触发条件（任一）**：

- 看板经常截断（>1500 会话，或截断提示出现频率高）；
- 委派量需要扇出（workflow 远端化 / 编排需求真实出现）；
- OpenCode 版本升级导致异常（→ 版本矩阵 + nightly 契约测试）；
- 明确需要某能力，且答得出属于哪一轨。

> **2026-12-02 更新**：第四条触发条件已满足——收到真实需求「委派模型白名单」
> （[#153](https://github.com/yhuan416/dsh-opencode-client/issues/153)，`[delegate]` 轨）。
> **2026-12-03**：该需求已落地 master（PR #155 + 配置路径 #156），但**暂不发布**——继续攒 §2 条目，
> 发版时连同 §9 归档一起处理。

## 1. 2.3.3（patch，条件性：仅在要开启 `delegate.autoArchiveAfterHours` 前）

`autoArchiveAfterHours` 默认 `0` 关闭，关闭时下列问题不触发；但**修复前不要把自动归档用于生产**
（2.3.0 的自动归档仍是实验性，且只覆盖本版之后、本插件创建的 completed 委派）。

- [ ] sweep 增加远端 `time.busy > time.idle` 判断（避免归档被续聊会话）——当前只用
      `time.updated` / `time.idle` 是否晚于 `settledAt` 1 分钟来判断「有人续聊过」
- [ ] sweep PATCH 前重读账本 `archivedAt` / `archiveHandledAt`（防止打回用户刚 unarchive 的会话：
      sweep 的候选行是加载时的快照，用户 unarchive 后账本已变更）
- [ ] `settledAt` 改用远端 `time.idle`（跨机时钟：当前用本地完成时间 + 60s 容差，两端时钟漂移会误判活跃）
- [ ] `confirmArchive()` 抽取（手工 `opencode_session_archive` / sweep / `scripts/e2e-live.mjs` 三份实现）
- [ ] 文档：NTP / 时钟假设；回滚到 2.2.1 后无 unarchive 入口（归档会话只能靠 OpenCode 自身或其他版本恢复）

## 2. 2.4.0（观测规模与兼容性，观察期后按证据排期）

> **已合入 master、待 2.4.0 发版**（本版暂不发布，攒够多项再发）：
> **委派模型白名单 + 配置路径**（#153；PR #155 / #156 已合入）：`delegate.allowedModels` +
> `servers[].allowedModels`、`/policy` 路由、设置页编辑器、`opencode_models` 标注、参数 `enum`。
> **本 PR（#157）待合入**：`opencode_children` 行展示 model / `agent=` / outcome / 成本（缺失省略，
> 成本 >0 才显示）；e2e 暖缓存断言（预热后**首个** board 读取命中快照 → 失效后重取）与预热快照单测
> `test/warm-cache.test.js`。OpenCode 2 的会话对象只有 `agent`，没有 `mode`（`mode` 是 agent 定义上的
> primary/subagent 分类，不是会话字段）。发版时这些一并移入 §9。

- [ ] **`agentOptions` 模型映射（2026-12-03 评估后暂缓）**：宿主 `AgentOptions` 的 `provider`/`model`
      是**宿主 LLM 路由**（`subagent` 工具在 `llm.resolveCallConfig` 校验），不是远端 ref；要做需加
      宿主路由 → 远端 ref 的映射表（`delegate.modelMap`），并且宿主得把 `subagent` 实例绑到
      `opencode-<server>` 才用得上。插件自有的 `opencode_delegate(model=)` + 参数 `enum` 已覆盖自己的委派工具；
      **未覆盖**的是宿主 `subagent` 工具与 workflow 的 `agent(prompt, {provider, model})` 两个插座
      （`docs/subagent-seam.md` §1.1，均受 `agentOptions` 门控）。暂缓；要做时按「未知 key 拒绝、
      variant 冲突拒绝、`maxTokens` 继续拒绝」实现。
- [ ] 看板 >1500 会话策略：自然 cursor「加载更早」/ 窗口化 / `query=` 收窄（n100 预计约 11 天触顶）
- [ ] 版本矩阵 + nightly 契约测试（OpenCode 2.3 / 2.4；`session.list` 的 limit/cursor/`archived` 语义）
- [ ] `@opencode/client` 2.4.3 升级（纯增量：188→195 端点、新增 space/flag/browser tunnel、
      `Machine.Info` 改 `status` 联合、`Model.Type` 增 realtime/embedding/transcription，0 删除；
      2.4.3 客户端对 2.4.2 服务端实测可用）。前置：一台 server 升 2.4.3 跑 `npm run e2e`；升级时
      `dependencies` 与 `opencode.client` 必须同一次改，门禁会拦不一致。
- [ ] insights 每 server 归档计数扫描的开销优化（或改由 stats 派生）
- [ ] 客户端 idle 列表虚拟化（1500 行展开态）
- [ ] `/list` 的 `?archived=` 入口（若外部需要）
- **§1.3 原观测收尾项**（按仍需做排序）：
  - [ ] 设置页复用客户端 board store（去掉自己的 15s 轮询）——先量收益再决定
  - [ ] 可选 `?timing=1` 调试字段（SWR 响应已带 `at` / `stale`，可能永远不需要）
  - [ ] 把 1.1.x 批次的真机数值写进
        [design doc](docs/plans/2026-11-28-opencode-observe-performance-design.md) §6
        （看板暖 <300ms、7 天卡 <800ms、热力 <1s、skills 不阻塞）
  - [ ] 候选：board 改 SSE 事件驱动 + 兜底轮询（先量当前 5s 轮询的实际成本）

**待裁决策（未定，观察期后一起裁）**

- **版本矩阵**：要不要做 OpenCode 2.3 / 2.4 双向 e2e + 按 `/api/info` 版本跑的 nightly 契约测试？
  （发到 npm 后用户版本会更分散；上面对应条目是候选方案，待裁的是范围与是否值得。）
- **routing 的 per-server `directory`**：是否进 subagent 模板默认值。
- **workflow backend 是否默认开**：与 §5.2 的扇出一起裁；默认保持 `spawn`（本地），不放大远端成本。

## 3. 编排（暂缓，等真实需求与量化）

> `agentOptions` 仍**暂缓**（宿主路由需映射表 + 宿主侧 `subagent` 绑定，见 §2）。workflow 后端
> **已经可以**改指 `opencode-<id>`（`docs/subagent-seam.md` §1.1 插座②），只是 `agent(prompt, {provider, model})`
> 的模型覆盖要等 `agentOptions`；children 树的聚合属于 §5.2，等真实需求再论证。本节的扇出默认仍跑 `spawn`。

## 4. 3.0.0（契约清理）

- [ ] 移除 `/about`、`/upgrade`（自 2.3.0 起 deprecated、已无插件 UI 调用方；提前一个 minor 通告，
      响应形状在 2.x 内保持不变）
- [ ] 再评估 `/list`（1.x compatibility promise 覆盖，**不承诺一定移除**）
- [ ] 归档保留策略作为一等语义：保留 N 天 / tombstone 生命周期（当前 tombstone 上限 5000，无时间维度）

## 5. 暂缓（重新论证前不做）

> 均超出「core / observe / delegate」的薄接入边界；**等真实使用中确实不方便时再重新论证**，
> 论证时必须先给「只读预览 / 不可逆边界 / 失败回滚」设计，且默认关闭。
>
> **2.3.0 的唯一例外是可逆归档**：它可逆、只碰持久化账本内由本插件委派创建的会话、不改消息/历史
> （论证见 `docs/plans/2026-12-02-2.3.0-session-lifecycle.md` §B），因此不被本节的「不改远端会话」边界排除。

- `opencode_revert` 检查点（stage → 审批 → commit/discard）：修改远端会话历史，与 §6「会话 part 编辑/删除」
  和「会话运维交给 OpenCode」冲突；`unrevert` 无原生端点，风险高。
- `opencode_worktree`（create/list/remove）：替远端管理项目工作树。若只是「委派别改主工作区」，
  优先用**委派参数透传 `directory`**，由调用方准备目录，插件不创建/清理。
- 委派改动预览进入审批卡：把插件变成远端改动的审批层，依赖上面两项；如要做，先限定为**只读 diff 展示**。

### 5.1 已记录取舍（2.2.1，暂不实现；重新论证前不做）

- `readLastAssistant` 的 `notAfter` 有界时，缺 `time.created` 的消息按 fail-closed 跳过：无法证明
  属于冻结轮次时宁可丢，异常数据下可能把可见答案判成缺失（→ error，不标已读）；无 `notAfter`
  的旧调用保持原行为。彻底修复需要上游按消息 id/turn 关联或服务端提供 `before` 过滤。
- 显式 `finish` 不在 canonical 枚举时仍落 `error`：白名单只认 `stop`/`tool-calls`，`rawFinish`
  别名归一化只在 `finish` 缺失时生效；v1/未来 adapter 若把 `end_turn`/`tool_calls` 等直接写进
  显式 `finish` 会被判失败，将来可让显式值也走同一别名表（或扩充 canonical 枚举）。
- 本地 `markSeen` 只看 `idleAt` 的窄窗口：`run.finished` 先置 `sawFinish`、listing 还没把 `idleAt`
  推进到新轮时，旧水位标记仍可能清掉新轮的本地未读（远端 marker 单调、安全，下一次 listing 会恢复；
  session 级 registry 的固有边界）。彻底修复需要把本地 finish 也绑定远端 idle 水位（事件不带
  turn/id 时做不到）。

### 5.2 编排延后（等真实需求与量化证据）

触发条件（任一）：一次确实需要 ≥3 个并行子任务；手动多次 `opencode_delegate` 明显不够；
台账显示远端并发/延迟/成本可接受。

- workflow 扇出切远端（配置级）：`workflow-ptc.provider` 从 `spawn` 改为 `opencode-<id>` /
  `opencode-auto`；先量化并发、延迟、成本，再决定是否默认开（默认保持 spawn）。
- `opencode_children` 跨层委派树聚合：单层 children 已有；等扇出/嵌套真的出现再做。
- 验收（原 §1.1）：workflow 扇出跑在远端 OpenCode 且结构化出参可靠；台账能回答「这次花了多少、为什么失败」。

## 6. 明确不做（边界，要做先改定位）

| 项 | 为什么不做 |
|---|---|
| 替远端改配置（agents / models / providers / MCP / plugins / credentials / policies） | 管理实例 ≠ 观测或委派；高风险且与定位无关 |
| 接管远端会话内部（revert / part 编辑 / 工作树管理 / 改动审批） | 会话内操作交给 OpenCode 自己的 TUI/Web；插件只观察状态、只透传参数（见 §5） |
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

> **唯一例外**：2.3.0 的可逆归档——可逆、只碰持久化账本内由本插件委派创建的会话、不改消息/历史
> （论证见 `docs/plans/2026-12-02-2.3.0-session-lifecycle.md` §B，见 §5）。

## 7. 上游阻塞 / 依赖宿主（我们自己推不动）

| 项 | 现状 |
|---|---|
| 结构化输出 `format` | 上游 bug；现用 prompt 约束 + 本地校验，等修复后恢复真 format |
| `experimental.policies` | 只在 2.x 生效 |
| `backgroundSubagents` | 部分构建仍为 `false` |
| v2 Web UI iframe 免登录 | 需要 dsh 宿主侧注入 Basic auth 的同源代理；现在要在嵌入的 UI 里手动登录 |
| v2 的 share / todo / tool-ids / text-search | 无 v2 端点，插件明确报错；替代方案（外部存储 / shell 近似）价值未论证 |
| `POST /api/session/{id}/wait` | 部分 2.x 构建返回 503，已由 SSE 等待替代 |

## 8. 决策记录（append-only）

> 保留当时结论与理由；已执行完/被取代的只留一行，细节见 CHANGELOG 对应版本。
> 2.3.0 的关键决策：**可逆归档是 2.3.0 唯一的远端写例外**；**`autoArchiveAfterHours` 默认关、实验性**；
> **`/about`、`/upgrade` deprecated（3.0.0 移除）**；**分页语义分家**（看板聚合 vs `opencode_sessions` 自然分页）。

- **只支持 OpenCode 2（1.0.0，2026-11-27）**：传输层探测到 v1 直接 `opencode.v1_unsupported`；
  13 个 lib 文件的 v1 死分支已清。
- **语义跟随上游**：prompt 为 `{text,files}`、agent/model 走会话状态、完成看 `session.execution.*`、
  权限 `decision`、提问变表单、shell 异步；没有 v1→v2 翻译 shim。
- **传输统一走 `@opencode/client`**：`oc-client.js` 每台 server 缓存一个实例；SSE 走
  `client.event.subscribe`（2.1.0 Phase 2）。尚未 SDK 化的裸 HTTP：v1 `/global/health` 诊断兜底、
  per-session permission/form 回退里的 parse-first 补读（仅旧构建裸数组 / 非 JSON 时触发）、
  `scripts/e2e-live.mjs` 的 `/config/providers`。
- **探测/统计 SDK 化（2.1.0 Phase 1，2026-12-01）**：启动探测改 `client.server.info()`、统计改
  `client.experimental.session.stats`、活跃状态确认改 `client.session.active()`；探测缓存/瞬态负缓存/
  错误码语义不变（实现细节见 CHANGELOG 2.1.0）。
- **SSE 传输 SDK 化（2.1.0 Phase 2，2026-12-01）**：手写帧解析 + 重连循环 → `client.event.subscribe`
  的 AsyncIterable；SDK 不自动重连，supervisor（健康状态/退避/重试/看门狗）仍是插件的；用公开
  `ClientOptions.fetch` 钩子补回单帧 16 MiB 上限与 401 status 诊断（证据见
  `docs/plans/2026-12-01-sdk-phase2-event-subscribe-spike.md`）。
- **上游 client 锁版本**：`@opencode/client` 固定精确版本（现 `2.4.2`），插件版本独立；只在遇到
  兼容性问题或需要新端点时升级，每次升级单独 PR + `npm run check` + 真机 e2e + 更新 COMPATIBILITY。
  门禁禁止 `^` / `~` / `*`。
- **结构化输出暂用 prompt 约束**：上游 format bug；本地校验 required 字段。
- **多 server 客户端聚合**：server 无联邦 API。
- **权限默认 `ask`**：工具发起的委派走 dsh 审批卡；无 agent 的 HTTP 调用回落到 allow。
- **原生 subagent 一次性、远端会话可续**：外部 provider 无法实现 `prepareContinuable`；续用通过
  `opencode_prompt(session=)`（2.0 起唯一入口，任务级）或 `opencode_prompt`（消息级）。
- **直接操作 vs 委派**：确定性操作走 shell/read/git 等直连工具；开放式任务才走远端 agent。
- **发布方式（1.2.0，2026-11-28）**：npm 主通道（`publishConfig` + `prepublishOnly` 门禁 + tag 触发
  `publish.yml`，OIDC + provenance），git / 本地 checkout 作开发通道。推翻 1.0.0 的 git-only 定稿，
  原因见 CHANGELOG 1.1.3 / 1.2.0。
- **不做预算是刻意的**：`cost=0` 的模型会让阈值失真，观测已覆盖成本可见（2026-11-27）。
- **SSE 健康看当前状态（1.2.1，2026-11-30）**：对外信号是 `state`（connecting|open|reconnecting|failed）
  + `lastError`，终身 `connects`/`attempts` 只作诊断；200 后存活不足 3 s 算失败，连续失败到阈值进
  `failed` 终态并可手动重试。原因：终身计数被 UI 当告警会永久钉住；「200 后立刻断开」的假健康重连
  会掩盖真实故障。
- **异步派遣对接 subagent provider seam（1.3.0）**：`opencode_delegate` 按调用选
  `provider: opencode-<server>` 并调 `ctx.subagents.startActivation(delivery: 'parent')`；单工具、
  无自动路由、无每台工具行。jobs seam 留给长命令/构建类，两者语义不同不互相替代。
- **委派会话标题从任务派生（1.2.1，2026-11-30）**：`dsh delegate: <任务首行摘要>`（`title=` 可覆盖），
  原生 provider 用 `<label> · <摘要>`。原因：固定标题让并行派遣与历史会话无法区分。
- **阻塞/异步分工（1.5.0，A5）→ 2.0 已执行**：`opencode_subagent` + `POST /delegate` 同步等待路径已删除，
  `opencode_delegate` 异步激活是唯一默认入口；附件缺口按 #101 决策接受并写入 COMPATIBILITY。
- **可逆归档是 2.3.0 唯一的远端写例外（2.3.0，2026-12-02）**：可逆、只碰持久化账本内由本插件委派
  创建的会话、不改消息/历史；因此不被「不改远端会话」边界排除（论证见
  `docs/plans/2026-12-02-2.3.0-session-lifecycle.md` §B）。`opencode_session_archive` 非委派会话
  明确拒绝且零请求，不做删除。
- **`autoArchiveAfterHours` 默认关、实验性（2.3.0）**：默认 `0` 关闭；仅持久化账本可用时生效，
  只覆盖本版之后、本插件创建的 completed 委派（≤2.2.1 没有账本）；修复前的构建不建议生产启用。
- **`/about`、`/upgrade` deprecated（2.3.0）**：设置页移除自带升级检查后已无插件 UI 调用方；
  响应形状在 2.x 内不变（2.1.0 的 HTTP 相容承诺），计划 3.0.0 移除。
- **委托等待上限可配、超时不再杀远端（2.3.1，2026-12-02）**：`delegate.waitMs`（默认 `900000` 毫秒，
  `0` = 无上限）覆盖 delegate / `opencode_prompt(wait=true)` / command / init。dsh 对**已结算**的
  activation 也会 dispose（`accept()` → `result.then(finish)` → `finishDisposal` → `run.dispose()`），
  原 dispose 无条件 `POST /interrupt`，所以「15 分钟不再等待」会变成「杀掉仍在跑的 turn」（idle
  `outcome=interrupted`）；现在 dispose 只在尚未结算时中断。要主动停远端用 `opencode_abort`。
- **分页语义分家（2.3.0）**：看板/`opencode_board`/`/list` 走 cursor 聚合到 1500 行并显式暴露
  `truncated`；`opencode_sessions` 默认视图走自然分页（每台一页 + 服务端自己的 `nextCursor`，
  固定 `order=desc`）。两者不混用（误用看板聚合 cursor 会跳过第 51–1499 行）。
- **版本口径：上游基座进 `package.json`，不进版本号（2026-12-02）**：`opencode.client` = 精确
  `@opencode/client` 版本、`opencode.server` = 支持的 server 区间（`>=2.0.0 <3.0.0`）；门禁要求
  `client` 与依赖相等、`server` 有上界。评估过 `2.4.3-1` 这类后缀：npm 里是 prerelease
  （`2.4.3-1 < 2.4.3`）、发布需显式 `--tag`、DSH `newerVersions` 用 `semver.gt` 过滤、插件页
  `updateCandidate` 排除 prerelease，修复版会从更新链路里消失，故不采用。

## 9. 归档（已完成，一行一条；细节见 CHANGELOG）

- **版本线**：`0.2.0` v2 端到端 → `0.6.0` 观测台 v0 → `0.7.x` 用量/未读/清单门禁 → `0.8.0` 观测可信度
  → `0.9.0` 洞察与活跃度 → `1.0.0` 删除 v1、传输迁移 → `1.1.0` 版本/更新检查 → `1.1.1` 观测台性能
  （统一调度 / SWR + 预热 / board store）→ `1.1.2` 卡片系统 / 远端可编辑 / 权限诊断 →
  `1.1.3` npm 主通道 → `1.1.4` OIDC + provenance → `1.2.0` 文档与仓库对齐、脱敏 →
  `1.2.1` 重连告警语义 + 委派会话标题 → 2.x 见下列条目。
- **已废弃**：插件页远端会话聊天（2026-11-26 定位收敛，决策记录见
  [docs/chat-ui-proposal.md](docs/chat-ui-proposal.md)）。
- **历史残项已清**：v1 删除、client 迁移、`opencode_children` 的 `outcome`/`model`、
  `opencode_messages` 的 `include`（由 `type=` 覆盖）、`read_file` 截断提示。
- **文档重整**：2026-11-28 把原 §0.1–§8、§11 的完成清单从本文件移出（内容已在 CHANGELOG 与 git 历史里）；
  2026-12-02 重构为「观察期 → 2.3.1 / 2.4.0 / 3.0.0 路线图 + 暂缓/边界 + 归档」结构。
- 1.5.0：删除 `opencode_share` / `opencode_tools`（OpenCode 2 无端点），工具数 31→29；client bundle 的
  scheduler timer / visibilitychange / `<style>` 由 `apply()` 返回的 fiber disposer 清理；删除重复的
  `insightBarsSkeleton` / `insightActivitySkeleton` 声明；skills 扫描被新筛选取代后不再把 loading 置
  false；README 两版 UI 描述对齐（面板内视图 + 返回/↗）。
- 2.0.0：删除阻塞派发链路（`opencode_subagent`、`/delegate`、`lib/run.js`），工具数 29→28。
- 2.1.0：HTTP 面 43→15 条（删除 28 条工具能力镜像路由，保留集合与删除清单见 CHANGELOG 2.1.0；
  `/list` 因 1.x 兼容承诺留到 3.0.0 再评估）；SDK Phase 1/2 迁移（启动探测/统计/SSE 收进
  `@opencode/client`，保留原健康语义、帧上限与全部 sse/board 测试）。
- 2.1.1：旧 §8 P3 11 条全部修复（HTTP `/seen` server 显式拒绝、board 过滤计数、delegate 复用
  `server-select`、wait 锁下沉、SSE completion 时间基线、single-flight per-caller signal、
  `prepareTurn` 原子化、看板台账骨架、同会话并发 run 拒绝、次级请求失败态+重试、`parseFailures`
  滑动窗口 + `/board` 暴露），PR #125 两轮 review 同批修复，无 defer。
- 2.1.2：委派/等待完成自动已读（`markSessionSeen` 推 idle 水位；异步 `provider.settle()` 与同步
  `waitAssistant.finish()` 共用，成功后 `invalidateSnapshot`；`autoSeenDelegations: false` 两条路径
  都关，`opencode-auto` 自动继承）。
- 2.2.0：`opencode_session_context`（只读上下文摘要，不返回正文）+ `opencode_prompt` fire-and-forget
  返回 `inboxId`/`delivery`（`wait=true` 不变），工具数 28→29，无新宿主路由、无新远端写。
- 2.2.1：`Session.view` 自动已读收尾（`pollV2` 水位冻结并停掉后续 poll、finish 改白名单
  `stop`/`tool-calls`、同步 `finish()` 复用白名单、本地 `observation.markSeen` 改水位语义、
  冻结后的失败事件/assistant 读取按选中水位过滤）；3 条已知取舍见 §5.1。
- 2.3.0（范围 A）：看板会话列表分页聚合——按 cursor 聚合到 `SESSION_MAX_SESSIONS` 1500 行
  （整页 500 时 3 个请求；请求总数硬上限 `SESSION_MAX_PAGES` 12）；跨页按 id 去重、中途页失败整次
  报错不缓存；`truncated` 暴露到 `/board`（顶层 `sessionLimit` / 每台 `truncated`）、
  `opencode_board` 与看板提示。
- 2.3.0（范围 A 发版前 P1）：短页 + 非空 cursor 探针 / 幻影 cursor 能力位（短页不再直接当成列表
  结束；探针空页缓存 10 分钟 TTL，n100 型「474 短页 + 非空 cursor」首轮 2 请求、之后 1 请求）；
  归档分区补同款修复（200 钳位不再漏第 201+ 条归档会话）。
- 2.3.0（范围 A 发版前尾巴，`fix/2.3.0-tails`，PR #143）：多 server `opencode_sessions` 的
  `truncated` 计入「合并行数 > limit」；重复 cursor 报 `truncated=true`（不再冒充完整列表）；
  `/list` 补加法字段 `servers[].truncated`；截断文案打印真实聚合行数（`limitReason` =
  rows/pages/loop）与 `cap 1500`；`/servers/update` 成功后清归档过滤与幻影 cursor 能力位；
  文档测试数对齐。
- 2.3.0（范围 C）：持久化委派账本 `lib/delegation-registry.js`——`ctx.storageDomain` 自有 domain
  `opencode_client_delegations`，最小字段 server/session/createdAt/stopReason/settledAt/archivedAt/
  archiveHandledAt（不含消息正文/凭据），live 上限 2000 + tombstone 上限 5000，fail-open、
  无 storage-host 回退内存、损坏文档跳过。
- 2.3.0（范围 B）：`opencode_session_archive` list/archive/unarchive——只碰账本内委派会话，非委派
  明确拒绝且零请求；`PATCH /session/{id} {archived}` + `session.get` 校验，不做删除；运行中默认
  拒绝（`force=true` 才允许）；工具数 29→30。
- 2.3.0（范围 D）：`delegate.autoArchiveAfterHours` 自动归档（默认 `0` 关闭；每小时 sweep、完成
  ≥N 小时的 completed 委派、写前活性校验、deferred 独立标记、指数退避 1h→24h、server 冷却、
  幂等；只在持久化账本可用时生效）。
- 2.3.0（范围 E，PR #140）：设置页移除重复的升级检查，版本更新交给宿主插件管理器——「关于」块只留
  静态身份，删除版本 chip / 详情页 badge / server 卡升级箭头 / `aboutStore` 与 upgrade 定时器；
  `/about`、`/upgrade` 路由保留但标 deprecated（计划 3.0.0 移除）；工具数文档漂移门禁。
- 2.3.0（已知边界，已文档化，非缺陷）：归档只影响默认视图（`opencode_search` / `opencode_children`
  仍能看到归档会话）；老服务端无归档过滤时默认视图退回 2.2.1（含归档）；`autoArchiveAfterHours`
  只覆盖本版之后、本插件创建的 completed 委派。
- 2.3.0（终审 + 红队审计 9 条 P2 + non-blocking）：`archived=false` 下沉到调用方、运行中归档拒绝 +
  `force=true`、归档列表 cursor 分页、`archived=true` 能力位、启动探测 401/403 server 冷却、孤儿行
  24h 收敛为 `stale/aborted`、tombstone 容量、`delegation-registry.close()` 幂等、归档缓存与 SSE
  `session.archived/unarchived` 失效、裸 404/非 JSON 401 分类、截断看板归档扫描与幽灵行等全部修复，
  无 defer（逐条见 CHANGELOG `2.3.0`）。
- **历史 review 修复线**：1.3.1（`https://` 静默降级、raw 断流不 settle、无绝对超时/体积上限、SSE
  只认 LF-LF）、1.4.0（看板假 idle、缓存键/SWR 无界增长、阻塞委派超时不中止远端）、发版前评审
  （SSE 大帧误伤、`title=`/健康行回退、阻塞委派 `finish=error` 误记成功、`outputSchema` 校验、
  `/probe` 假成功）、2.1.0 SDK Phase 2、2.1.1 P3 11 条、2.2.1 non-blocking、2.3.0 审计/终审——
  全部修复、无 defer（逐条改法与测试见 CHANGELOG 与 git 历史；旧 §8 修复清单已压缩到此）。
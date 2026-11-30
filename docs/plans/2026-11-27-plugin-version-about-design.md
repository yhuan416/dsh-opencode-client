# 插件自身版本 / 仓库 / 更新检查 —— 设计（2026-11-27）

> 需求：OpenCode 看板页和插件设置页直接展示**插件自己的版本号 + GitHub 仓库链接 + 版本更新检查**，
> 交互参考 dsh-context 在 DSH 插件详情页里的「版本」区（已是最新版本 / 可更新 / 重新检查）。
> 结论：DSH 内置版本区不适用于本插件，必须插件自己实现；本文是实现依据。
>
> **修订（1.4.1，issue #92）**：版本查询已从 GitHub Releases 改为 **npm registry
> `dist-tags.latest`**——npm 是安装通道，GitHub Release 可能漏建/滞后，导致 1.2.1/1.3.0
> 已发布却仍提示"已是最新"。旧的 GitHub `/releases/latest` + `/tags` 回退逻辑已移除；
> `published_at` 不再上报（`dist-tags` 不含发布时间），发布页仍链接到 GitHub Release
> （publish workflow 现在会自动创建它），非 GitHub 仓库回落到 npm 版本页。

## 1. 根因（为什么不能复用 DSH 内置能力）

DSH 插件详情页的「版本 / 来源信息」由 `@deepseek-ai/dsh-client-ui-plugin-manager` 渲染，
版本区是否出现只取决于安装源：

```
listsVersions = pkg.update === 'registry'          // versions.tsx
```

本插件在本机是 profile 依赖 `file:/home/user/workspace/gitlab/dsh-opencode-client`
（`plugin_manager list_bundles` 实测：`version: 1.0.0`，无 `update` 字段），
因此详情页只有 DSH 自己生成的「来源信息（代码来源 file:… / 当前版本 1.0.0）」，
**没有版本检查，也无法通过配置开启**。要显示 GitHub 链接与更新状态，只能插件自己画。

## 2. 目标与非目标

**目标（v1）**

- 看板页（`main` 槽，左栏 OpenCode 页）头部：紧凑的 `v1.0.0` 版本 chip，点击打开 GitHub 仓库
- 插件设置区（`plugins.detail.section` 里已有的 OpenCode 设置页）底部：「关于」块
  —— 版本、仓库链接、版本检查状态、上次检查时间、重新检查
- 检测到新版本时出现**可更新到 vX** 的提示与「更新」入口（动作见 §6）
- 检查失败/断网只降级检查区，不影响版本号与仓库链接

**非目标**

- 不把插件发布到 npm、不切换安装源（那只解决 DSH 详情页的内置区，不解决看板页）
- 不做自更新（不替用户 `git pull`、不改运行中的插件文件）
- 不做 i18n 重构（本插件客户端 UI 现有文案均为中文，本次保持一致）
- 不做「本机检出落后 origin N 个提交」这类开发态信息（后续可加，见 §9）

## 3. 事实与可复用件

| 事实 | 值 |
|---|---|
| 插件版本 | [package.json](../../package.json) `version: 1.0.0`（唯一事实源） |
| 仓库 | `https://github.com/yhuan416/dsh-opencode-client`（公开） |
| 发布方式 | npm（主通道，`dist-tags.latest`）+ 同 tag 的 GitHub Release（1.4.1 起由 publish workflow 自动创建） |
| 版本接口 | npm registry `GET /-/package/dsh-opencode-client/dist-tags`（1.4.1 起；此前为 GitHub `/releases/latest`） |
| 安装源 | `file:/…/dsh-opencode-client`（path 安装，DSH 侧无 update 能力） |

复用：

- [lib/version.js](../../lib/version.js)：`compareVersions()`（pre-release 语义）、
  `latestVersion()` 的「成功缓存 24h / 失败缓存 1h」模式
- [lib/routes.js](../../lib/routes.js)：`GET /api/opencode-client/upgrade` 的「宿主代取 + 缓存 + 降级」模板
- [lib/client.js](../../lib/client.js)：`TONE` / `styles` 主题 token、`fetch('/api/opencode-client/…')` 模式、
  已注册的 `plugins.detail.section`（`RemoteSection`，order 60，仅本包页面渲染）

## 4. 宿主：`lib/about.js` + 一条路由

`GET /api/opencode-client/about`（`?refresh=1` 绕过缓存强制重查）

```jsonc
{
  "ok": true,
  "plugin": {
    "name": "dsh-opencode-client",
    "version": "1.0.1",
    "repository": "https://github.com/yhuan416/dsh-opencode-client",
    "license": "MIT"
  },
  "install": { "source": "file:/home/user/workspace/gitlab/dsh-opencode-client", "update": null },
  "latest": {
    "status": "latest",            // latest | update-available | unavailable
    "version": "1.0.1",
    "url": "https://github.com/yhuan416/dsh-opencode-client/releases/tag/v1.0.1",
    "publishedAt": "2026-11-27T13:11:04Z",
    "checkedAt": 1764260000000,
    "error": "…"                   // 仅 status=unavailable
  }
}
```

实现要点：

- **版本/仓库**：`new URL('../package.json', import.meta.url)` 读取本包 package.json（ESM 下可用，
  兼容 pnpm 软链到工作区真实路径）；仓库 URL 归一化 `git+https://…git` / `git@github.com:…` → https。
- **安装信息**：`ctx.get('pluginManager')?.listBundles()` 找自己 → `{ source, update }`；
  服务不存在时省略 `install`，不阻塞其余字段。
- **最新版本**：`GET https://registry.npmjs.org/-/package/dsh-opencode-client/dist-tags`
  （`accept: application/json`、`user-agent: dsh-opencode-client`），取 `latest` 并归一化版本；
  用 `compareVersions(latest, current)` 判定 `update-available`；成功缓存 24h、失败 1h。
  404 / 429 / 网络失败都降级为 `unavailable` 并可回退上次已知版本。
  并发冷查询共享同一个 in-flight 请求，`refresh=1` 跳过缓存但仍并入在途请求；
  build metadata（`+sha`）在比较前剥掉（compareVersions 无法排序它）。
- **降级**：网络/解析/限流失败 → `status: 'unavailable'` + 中文 `error`，HTTP 仍 200（前端好渲染）；
  上次成功过的检查会把 `version`/`url` 带进降级结果并标 `stale: true`，更新提示不因断网消失。
- 依赖注入与 `versionSource` 同款：`createRoutes({ aboutSource })`，测试可注入 fake fetch。

## 5. 客户端：两块 UI

**看板页头部**（`OpenCode 会话` 行，右侧「更新于 HH:MM」旁）

- 常态：`v1.0.0` chip（`title` 显示仓库 URL，点击新标签打开仓库）
- 可更新：`v1.0.0 · 可更新 v1.1.0`（warn/info 色点，点击触发 §6 动作）
- 检查失败/未检查：只显示 `v1.0.0`，不报错、不加红点

**插件设置区底部「关于」块**（语言与 dsh-context 截图的版本区对齐）

```
关于 dsh-opencode-client
版本      v1.0.0
仓库      https://github.com/yhuan416/dsh-opencode-client ↗
版本检查  ✓ 已是最新版本 · 上次检查于 20:47          [重新检查]
          ⬆ 可更新到 v1.1.0（发布于 2026-11-27）      [重新检查] [更新]
          ⚠ 无法连接 GitHub · 重试                    [重新检查]
```

- 数据获取：模块级单一 store 供三个挂面共享（看板 chip / 设置区块 / 详情页 badge）——页面首次挂载 `GET /about` 一次，
  后续挂载复用；「重新检查」→ `GET /about?refresh=1`，所有挂面同时刷新；不接看板的 15s 轮询。
- 状态：加载中 / 已加载 / 失败三态分开；失败显示「无法读取版本信息」而不是永远「读取中」；
  重新检查失败在块内回写一行提示，旧结果不冒充新结果。
- 样式只用 `--dsw-alias-*` 主题 token，手写控件（不引 `dsh-client-ui-primitives`，遵循 DSH practices）；
  状态色沿用现有 `TONE`，但 warn **文字**用 `color-mix(… 60%, label-primary)` 加深——amber-500 填充色在浅色主题只有 ~2:1，
  与看板「需要你」标签同一处理（色点仍用填充色）。
- 可选低成本增强（建议同批）：`plugins.detail.badge` 在插件标题旁加「可更新」标签。

## 6. 「更新」动作（已定：引导式 A）

- 若 `install.update === 'registry'`：看板 chip 点击 → `pluginNavigation.openBundle('dsh-opencode-client')`，
  跳到 DSH 插件页用原生更新流程；设置区不再重复放「更新」按钮（DSH 自己的「版本」区就在页面上方），只留一行提示。
- 否则（`file:`/`link:` 路径安装）：按钮 → 新标签打开发布页；设置区显示可选中复制的
  `git -C <插件目录> pull --ff-only`（只展示，不执行）。
- `git` 源安装（插件市场常见形态）：同「否则」——按钮打开发布页，更新由 DSH 插件市场 / 重新安装完成。
- 不实现宿主 `git pull`、不调用插件管理器 `updateBundle` 远程方法（权限与失败面都不可控）。
- 不实现宿主 `git pull`、不调用插件管理器 `updateBundle` 远程方法（权限与失败面都不可控）。

## 7. 错误与边界

- GitHub 限流（403/429）/网络失败/返回内容无法解析：`unavailable` 降级 + 中文原因，HTTP 仍 200；
  上次成功过的检查保留 `version/url` 并标 `stale: true`，更新提示与发布页链接不因断网消失。
- 并发：客户端共享一次加载，宿主合并 in-flight 请求（冷启动 2 个挂面也只打一次 GitHub）；
  `refresh=1` 跳过缓存但并入在途请求。
- 版本：build metadata（`+sha`）在比较前剥掉，避免 compareVersions 判等导致漏更新。
- 仓库 URL 解析失败：隐藏仓库行，其余正常。
- pre-release：`dist-tags.latest` 是 npm 上的实际值，不再天然排除预发布；publish workflow 对含 `-` 的版本
  强制 `--tag next`（不移动 `latest`），当前版本是预发布时仍用 `compareVersions` 正确排序（预发布 < 正式）。
- 宿主无 `pluginManager` 服务（无 profile 启动）：省略 `install`，「更新」退化为发布页链接。
- 插件停用/卸载：无持久化写入，无副作用。

## 8. 影响文件与测试

| 文件 | 改动 |
|---|---|
| `lib/about.js`（新） | 读包信息、URL 归一化、npm registry 版本探测、缓存 |
| `lib/routes.js` | 新增 `GET /api/opencode-client/about`（约 25 行） |
| `lib/index.js` | 组装 about 依赖并传入 `createRoutes` |
| `lib/client.js` | About store + `useAbout()` + 看板 chip + 「关于」块 + badge（约 220 行） |
| `test/about.test.js`（新） | fake fetch：release 解析、tag 回退、预发布排序、缓存 TTL、in-flight 合并、force / 保留上次版本、失败降级、install 异常、路由 payload |
| `scripts/check.mjs` | 客户端字符串断言（版本 chip / 关于块 / 仓库链接存在） |
| `README.md`、`README.zh.md`、`CHANGELOG.md` | 功能说明与变更记录 |

验证：

1. `npm run check`（语法 + 单元 + manifest）
2. `curl 'http://127.0.0.1:3080/api/opencode-client/about'` 与 `?refresh=1`
3. 刷新 DSH 页面：看板 chip、设置区「关于」块、浅/深主题、窄宽、断网降级、重新检查

## 9. 后续可选

- 开发态信息：宿主读 git（`git describe` / `HEAD..@{u}`），在「关于」块显示分支/commit/落后提交数
- 当插件改为 npm 发布后，`install.update === 'registry'` 分支自动变成真正的一键更新（DSH 原生）

## 11. review 修订（2026-11-27，合入后复查）

按合入后 review 的发现逐条修掉：

- 客户端单 store（一次加载、共享刷新）、加载/失败/已加载三态、recheck 失败回写提示
- 宿主 in-flight 合并 + `force` 刷新 + 失败保留上次已知版本（`stale`）
- 错误文案中文化（限流/网络/解析）；仓库 URL 用 `URL` 归一化（`.git`、`#frag`、尾斜杠）；build metadata 剥离
- warn 文字对比度（color-mix 加深）；更新入口按 `install.update` 分流（registry 不再放空按钮）；
  路径安装显示可复制的 `git -C … pull --ff-only`；检查时间跨天显示日期
- 文档：本文件、COMPATIBILITY 路由清单、ARCHITECTURE 模块树、README/CHANGELOG
- 顺手修掉设置页既有的 `setLatestOpenCode` 未定义（ReferenceError 被吞的 `/upgrade` 死请求）
## 10. 实现状态（2026-11-27）

已实现，分支/工作区：`feat/plugin-about`（`git worktree` 于 `.worktrees/plugin-about`，从 `master` 迁出并 rebase 到 449e7f4，含 PR #50）。

- [lib/about.js](../../lib/about.js)：包信息、仓库 URL 归一化、GitHub Releases 检查（1.4.1 前为 GitHub tags 回退；现读 npm `dist-tags.latest`）、24h/1h 缓存
- [lib/routes.js](../../lib/routes.js)：`GET /api/opencode-client/about`（`refresh=1` 绕过缓存）
- [lib/index.js](../../lib/index.js)：组装 `createAbout`（`pluginManager.listBundles` 取安装来源）
- [lib/client.js](../../lib/client.js)：`useAbout()`、看板 header chip、设置区「关于」块、`plugins.detail.badge`
- [test/about.test.js](../../test/about.test.js)：14 条离线测试；`scripts/check.mjs` 增加客户端接线断言
- `npm run check` 全绿（145 条测试）；`createAbout()` 对本机真实 GitHub 实测返回 v1.0.1 / status=latest
- 未做：浏览器内视觉验证（运行中的 dsh 从主 checkout 加载插件，工作区未接入 profile），见 §8 验证清单

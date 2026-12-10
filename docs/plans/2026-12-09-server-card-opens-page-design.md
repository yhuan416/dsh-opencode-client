# server 概览卡改为打开该 server 的 OpenCode 页面 —— 设计（2026-12-09）

> 需求：看板顶部的 server 概览卡（如 e5 / n100 那张）当前点击是「只看这台」筛选。希望点击
> **直接打开该 server 的 OpenCode 页面**，作为一个显眼入口——不必滚到下面的会话列表里找这台
> 机器的某个会话才能进页面。
>
> 决策：**复用会话卡的内嵌 viewer（方案 A）**，筛选继续由顶部 chips 承担；不新增第二套隐藏交互。
>
> **修订（实测报错后）**：页面 URL 用 **server 根的 `/`**，不是 `<base>/server/<key>/`。v2 的 web
> router **没有 per-server 路由**——2.4.2 的解析器只认 `home(/)/settings/connect/components/
> new-session` 与 `/server/<key>/session/<id>`，2.4.4 的路由表只有 `/`、`/automations`、
> `/new-session`、`/settings`、`/server/:serverKey/session/:id`；其余一律抛
> `Unrecognised route!`（第一次实现踩的就是这个）。origin 本身已经定位到那台机器，所以根就是
> "该 server 的页面"。

## 1. 现状（代码事实）

- `serverOverview()`（`lib/client.js:1928`）整卡是一个 `button`，`onClick: onPick` →
  `choose(id)` → `setFilter()`；`title` 写的是「点击只看这台」。
- 顶部筛选 chips（`lib/client.js:3200` 起）只在 `servers.length > 1` 时渲染（「全部」+ 每台一个），
  点击同样是 `choose(id)`。也就是说**筛选已经有两份入口**，把卡片这份让出去不丢功能。
- 会话卡 `boardCard()`（`lib/client.js:1703`）`onClick: onOpen` → `setOpened({url,label,serverUrl,
  sessionId,serverId})`（`lib/client.js:3066`）→ 看板整块替换为内嵌 `iframe`（`lib/client.js:3114`
  起），带「← 返回」「↗ 新标签」，Esc 也返回。
- 深链构造 `boardSessionUrl()`（`lib/client.js:1563`）：`<base>/server/<base64url(base)>/session/<id>`，
  即 OpenCode v2 web router 的 `/server/<key>/session/<id>` 形状；同文件的 `boardServerKey()` 负责 key。

## 2. 目标行为

1. 点 server 卡 → 与会话卡**同一套内嵌页面**，URL 是该 remote 的 **web UI 根**
   （`server.url`，去掉尾部斜杠）。不拼 `/server/<key>/`：那不是一个合法路由（见顶部修订）。
2. 会话卡行为完全不变（仍然打开对应会话）。
3. 筛选保留在顶部 chips；只有一台 server 时 chips 不渲染，此时卡片点击=打开页面
   （筛选本来也没有意义）。
4. 卡片 `title` 改为「点击打开「<label>」的 OpenCode 页面」；卡片内层的「重试」按钮继续
   `stopPropagation`，不会误触打开。

## 3. 实现

- 新增纯函数 `boardServerUrl(server)`：返回去掉尾部斜杠的 `server.url`（web UI 根），
  空/缺失 url 返回 `null`。
- `serverOverview(server, usage, onOpen, usageError, onRetryUsage)`：`onClick: onOpen`，`title` 换文案。
- `BoardPage` 内新增 `openServerPage(server)`：`boardServerUrl` 为 `null` 时忽略点击，否则
  `setOpened({ url, label: server.label || server.id, serverUrl: server.url, sessionId: null,
  serverId: server.id })`。
- `opened` 渲染：`iframe` 的 `key` 由 `serverId + ":" + sessionId` 改为
  `serverId + ":" + (sessionId || "server")`（server 级没有 sessionId）。
- `__test` 暴露 `boardServerUrl` 供单测。

## 4. 边界与不做

- `server.url` 缺失/空：配置校验保证不会发生，代码仍防一手——点击无动作，不抛错。
- 需要登录/密码的 server：与会话卡完全相同的既有行为，本次不新增处理，也不改 `openOverlay`。
- 不做：卡片内加「筛选」按钮、把「386 会话 / 1 运行 / 0 待办」变成可点筛选、卡片右上角加
  第二个图标按钮（YAGNI，且第二套隐藏交互正是这次要消掉的东西）。

## 5. 测试

- 渲染测试（`test/client-render.test.js`）：`serverOverview()` 根节点的 `onClick` 调用 `onOpen`
  恰好一次；渲染树里出现「点击打开」文案；内层「重试」仍只触发 `onRetryUsage`。
- 纯函数测试：`boardServerUrl({url:'http://127.0.0.1:4096/'})` 等于 `http://127.0.0.1:4096`
  （尾部斜杠被吃掉，不拼 `/server/<key>/`）；`null`/空 url → `null`。
- `npm run check`（语法门 → manifest 门 → `node --test`）全绿。

## 6. 生效方式

插件在本机 profile 里是软链（`~/.dsh/profiles/web/node_modules/dsh-opencode-client` →
本仓），改完 `lib/client.js` 后刷新页面即可看到；不涉及重新安装或版本号变更（CHANGELOG 记
`2.5.0 (unreleased)`）。
# e5 / n100 的 OpenCode 实例密码配置经验

> 实机核对时间：2026-11-28（Asia/Shanghai）。两台都是 **OpenCode v2.4.2**。
> 本文**不写明文密码**，统一用 `$PW` / `<OPENCODE_SERVER_PASSWORD>` 占位；真实值在
> 各机 `~/.config/opencode/server.env`（见 §2）。关键结论附了实测结果或二进制依据（§5/§9）。

## 1. 一句话结论

两台机器用的是**同一套模板、同一个密码**：

- **服务端**：systemd user 单元 `opencode-web.service` 启动
  `opencode serve --hostname 0.0.0.0 --port 4096`，密码由
  `EnvironmentFile=%h/.config/opencode/server.env` 里的 `OPENCODE_SERVER_PASSWORD` 注入（文件 0600）。
- **认证形态**：OpenCode 2.x 的 **HTTP Basic**，用户名**固定为 `opencode`**；`/api/*` 与
  `/openapi.json` 会校验，`/`（Web UI 静态页）本身不校验。
- **客户端**：只有 n100 的 DSH（`web` profile）装了 `dsh-opencode-client`，把两台实例的
  URL + **明文密码**写在 `~/.dsh/profiles/web/cordis.patch.yml`。e5 的 DSH 没有这个客户端配置，
  e5 的实例只作为被调用方。

| 机器 | 主机名 | 实例地址 | 版本 | 密码来源（服务端） | 谁在消费 |
|---|---|---|---|---|---|
| n100 | `yhuan-n100` | `http://192.168.4.50:4096` | 2.4.2 | `~/.config/opencode/server.env`（0600） | n100 的 DSH |
| e5 | `yhuan-e5-desktop` | `http://192.168.4.65:4096` | 2.4.2 | 同上，**值相同**（0600） | n100 的 DSH 远程调用；e5 本机无 DSH 客户端 |

```
浏览器 / DSH ──HTTP Basic(opencode:$PW)──▶  :4096 /api/*   ✔
                                                  /（静态页）✘ 不校验
opencode acp / serve --stdio ──无 HTTP 认证──▶   stdio 模式会删掉密码环境变量
```

## 2. 密码到底存在哪：三个位置，别搞混

### 2.1 服务端真身（唯一的权威来源）

```ini
# ~/.config/opencode/server.env   权限 0600，owner yhuan，两机内容一致
OPENCODE_SERVER_PASSWORD=<同一个密码>
```

- 由 unit 的 `EnvironmentFile=%h/.config/opencode/server.env` 注入 serve 进程；
  **同用户**可在 `/proc/<pid>/environ` 读到（实测 n100 进程环境里有这一项）。
- 文件里**不要写 `export`**、不要加行内注释——systemd 的 `EnvironmentFile` 不是 shell；
  `@`、`-`、`_` 这类字符可以直接用，含空格/引号才需要引号包裹。
- **改完必须 `systemctl --user restart opencode-web`**，环境变量只在进程启动时读取。

### 2.2 客户端副本（n100 的 DSH）

`~/.dsh/profiles/web/cordis.patch.yml`（0600）第 111–124 行：

```yaml
- id: opencode-client
  name: dsh-opencode-client
  config:
    servers:
      - id: e5
        label: e5
        url: http://192.168.4.65:4096
        password: <OPENCODE_SERVER_PASSWORD>   # 明文，与 server.env 必须一致
      - id: n100
        url: http://192.168.4.50:4096
        password: <OPENCODE_SERVER_PASSWORD>
    permission: ask
    question: ignore
  disabled: false
```

这是 DSH 侧**唯一**的密码来源（插件配置层不展开 env / credential-ref，只接受字符串，见
`lib/config.js`）。服务端改密码而这里不同步，表现就是 **401 / offline**。

### 2.3 干扰项：`service.json` 不是这个密码

两机都有 `~/.config/opencode/service.json`，内容是形如 `{"password":"<随机串>"}`
（n100 还多一个 `"disabled": true`），**两机值不同**。实测拿它当 Basic 密码请求
`/api/info` 也是 **401**。

它属于 `opencode service`（托管后台服务，`serve --service`）的配置；服务注册文件在
`$XDG_STATE_HOME/opencode/service.json`（0600）。当前两机跑的是**普通 `serve`**，所以
`service.json` 与 4096 的口令无关。

> e5 还残留一份 **v2.3.0** 时代的注册文件
> `~/.local/state/opencode/service.json`（`http://127.0.0.1:49374`，pid 已死、端口未监听）；
> n100 没有这个文件。它同样是干扰项：判断“当前实例”只认 `opencode-web.service` 与 `:4096`。

### 2.4 密码解析优先级（读 v2.4.2 二进制字符串确认）

```
OPENCODE_PASSWORD            ← 优先
  └─ OPENCODE_SERVER_PASSWORD ← 常用
       └─ （仅 --service 模式）service.json 的 password
            └─ 都没有 → 随机生成（普通 serve 模式在启动日志打印 "server password <...>"，
                           --service 模式写入托管服务注册文件）
stdio 模式（acp / serve --stdio）：启动时 delete 掉这两个环境变量，不做 HTTP 认证
```

两个直接推论：

1. 只要 env 里设了 `OPENCODE_SERVER_PASSWORD`，口令就**只**由它决定，与
   `service.json`、`opencode.json` 都无关（`opencode.json` 里也没有 auth 配置）。
2. 如果某天 journal 里出现 `server password ...`，说明 **env 没生效**（文件路径/权限/没重启），
   serve 自己生成了一个随机密码——所有客户端都会 401：

   ```sh
   journalctl --user -u opencode-web --since today | grep -i 'server password'
   ```

## 3. 服务端配置（两台基本一致）

```ini
# ~/.config/systemd/user/opencode-web.service（两机相同）
[Unit]
Description=OpenCode Web Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.config/opencode/server.env
ExecStart=%h/.opencode/bin/opencode serve --hostname 0.0.0.0 --port 4096
WorkingDirectory=%h
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
```

差异只有一处：**n100 多一个 PATH drop-in**，e5 没有：

```ini
# ~/.config/systemd/user/opencode-web.service.d/environment.conf（仅 n100）
[Service]
Environment=PATH=/home/yhuan/.nvm/current/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
```

要点：

- 两机 `systemctl --user is-enabled opencode-web` 都是 `enabled`，且 `Linger=yes`，
  所以**不登录也会开机自启**。
- 绑 `0.0.0.0:4096` 是必须的：n100 的 DSH 要跨机调 e5。如果某台只给本机 DSH 用，
  可以改绑 `127.0.0.1` 并把客户端 URL 改成 `http://127.0.0.1:4096`，攻击面会小很多。
- n100 的 PATH drop-in 不是密码相关，但会影响 serve 拉起的 MCP 子进程（`npx` 找不到 node 时
  工具为空），复刻时别漏。

## 4. 客户端配置（n100 的 DSH / `dsh-opencode-client`）

- 插件对每个 server 发 `Authorization: Basic base64("opencode:" + password)`
  （`lib/http.js:37-41`，用户名写死 `opencode`）。
- 缺 `password` 时 probe 直接判 `missing-password`，板面显示未连接；收到 401 时提示
  “check OPENCODE_SERVER_PASSWORD”（`lib/http.js:146`）。
- 板面/设置里改远端时，密码字段**不回显**，留空 = 不修改；写回走 DSH 的 config-editor，
  落到 profile 的 `cordis.patch.yml`，由 HMR 重启插件（`lib/index.js:96-` 的注释）。
  不要用 `POST /servers` 整体替换（会丢 password）。
- e5 的 `~/.dsh/profiles/web/cordis.patch.yml` 里**没有** `opencode-client`
  （grep 无命中），所以 e5 的 DSH 不消费本机实例；e5 的 `dsh-web.service` 当前也是 failed 状态，
  这不影响 OpenCode 服务本身。

## 5. 复核命令（可直接复用）

```sh
# 只读探测：401 = 通了且要认证；000 = 网络/端口不通
curl -s -o /dev/null -w '%{http_code}\n' http://192.168.4.50:4096/api/info

# 正确凭据（避免密码进 shell history）
read -rsp 'opencode password: ' PW; echo
curl -s -u "opencode:$PW" http://192.168.4.50:4096/api/info
# → {"version":"2.4.2","pid":..., "hostname":"yhuan-n100","urls":[...]}

curl -s -o /dev/null -w '%{http_code}\n' -u "opencode:$PW" http://192.168.4.65:4096/api/info
```

本次实测矩阵（两机结果一致）：

| 请求 | 结果 |
|---|---|
| 无凭据 `/api/info` | **401**，`www-authenticate: Basic realm="Secure Area"` |
| `opencode:<正确密码>` | **200**，返回 version/pid/hostname |
| `admin:<正确密码>`（换用户名） | **401** —— 用户名不是任意值 |
| `opencode:<错误密码>` | **401** |
| `opencode:<service.json 里的密码>` | **401** —— 佐证 §2.3 |
| 无凭据 `GET /` | **200 text/html**（Web UI 壳子公开，不代表免密） |
| 无凭据 `/openapi.json` | **401** |

## 6. 改密码 / 轮换 runbook

顺序很重要：**先服务端、后客户端**，中间会有一小段 401 窗口。

1. 生成新密码（两机可不同，见 §7 建议）：
   `openssl rand -base64 24`（避免 `#`、空白、引号）。
2. 两机分别改 `~/.config/opencode/server.env`，保持 `chmod 600`。
3. 两机 `systemctl --user restart opencode-web`，确认 `is-active`。
4. 更新 n100 `cordis.patch.yml` 里两条 `password`（或在 DSH 板面逐台编辑，其它字段留空）。
   手工改 yml 后 `systemctl --user restart dsh-web`；走 UI 则由 HMR 自动重启插件。
5. 验证：§5 的 200，以及 `opencode_board` 显示 `2/2 live`。
6. 回滚：把 server.env 与客户端同时改回旧值即可；只回滚一边必然 401。

## 7. 安全评估与建议

现状的风险点，按优先级：

1. **HTTP 明文 + Basic**：Basic 只是 base64，同 LAN 可嗅探。仅限可信内网；跨网/公网必须
   加 TLS 反代（Caddy/Nginx）或走 `ssh -L 4096:127.0.0.1:4096` 隧道，客户端 URL 改本地端口。
2. **两机同密码**：一处泄露两台一起沦陷。建议按机器区分（`server.env` 各自生成），
   客户端逐台填。
3. **`0.0.0.0` 裸监听**：本次没查到 ufw 规则（命令不可用），按“局域网内任何人可打 401 爆破”对待。
   本次也未见 serve 侧登录限速配置；至少用 nftables/ufw 限制来源网段（如 `192.168.4.0/24`）。
4. **明文落盘两处**：`server.env` 与 `cordis.patch.yml` 都是 0600，可接受；确保
   `~/.dsh` 不被误提交/打包。不要为了省事把密码写进 `opencode.json`、shell rc 或命令行参数
   （命令行会进 `ps` 与 history）。
5. **`/` 公开**是设计如此（静态壳），不要用“浏览器能打开页面”判断“没设密码”；
   数据面始终看 `/api/*` 的 401。

## 8. 现象 → 原因 → 处理

| 现象 | 最可能原因 | 处理 |
|---|---|---|
| 所有 `/api/*` 401 | 密码不匹配 / 没带 Basic | 对齐 `server.env` 与客户端 `password` |
| 插件 probe 报 `missing-password` | 客户端条目没填 password | 补上（2.x 必填） |
| `connection refused` | 单元没起 / 端口不同 / 绑了 127.0.0.1 | `systemctl --user status`、`ss -ltnp \| grep 4096` |
| 改完 `server.env` 仍 401 | 没 restart，或客户端没同步 | 重启 serve + 改客户端 |
| journal 出现 `server password ...` | `EnvironmentFile` 没生效 | 查路径/权限/单元是否被覆盖 |
| 以为 `service.json` 是密码 | 那是 `--service` 托管模式的配置 | 忽略它（实测 401） |
| 发现 `service.json` / `~/.local/state/.../service.json` 里有密码和另一个端口 | `opencode service` 托管模式的历史残留（e5 是 v2.3.0 的） | 以 `systemctl --user status opencode-web` 和 `ss -ltnp \| grep 4096` 为准 |
| 浏览器能打开 `http://host:4096/` | `/` 是公开静态页，不代表免密 | 页面数据仍走 `/api/*` 的 Basic 认证 |
| `OPENCODE_PASSWORD` 设了却没按预期 | 它的优先级高于 `OPENCODE_SERVER_PASSWORD` | 两个都查，或只保留一个 |

## 9. 本次核对记录

- `opencode_board` → `2/2 live (e5, n100)`，说明 n100 DSH 里的两条明文密码当前有效。
- `/api/info` 两机均返回 `2.4.2`；hostname 分别为 `yhuan-n100`、`yhuan-e5-desktop`。
- 两机的 unit、`server.env`、`service.json`、`cordis.patch.yml`、`/proc/<pid>/environ` 均已核对
  （见 §2/§3）。
- 密码解析优先级、`service.json` 归属、stdio 行为来自 v2.4.2 二进制内嵌 JS 字符串
  （`OPENCODE_PASSWORD` / `OPENCODE_SERVER_PASSWORD` / `serve --service` / `service.json`），
  与实测 401/200 相互印证。

## 10. 文件清单（排障时按这个顺序看）

| 路径 | 机器 | 作用 |
|---|---|---|
| `~/.config/opencode/server.env` | 两机 | **密码权威来源**，0600 |
| `~/.config/systemd/user/opencode-web.service` | 两机 | 启动 serve + `EnvironmentFile` |
| `~/.config/systemd/user/opencode-web.service.d/environment.conf` | 仅 n100 | PATH（nvm），非密码 |
| `~/.dsh/profiles/web/cordis.patch.yml` | 仅 n100 | 客户端 URL + 明文 password（111–124 行） |
| `~/.config/opencode/service.json` | 两机 | `--service` 模式配置，**与 4096 口令无关** |
| `$XDG_STATE_HOME/opencode/service.json` | 仅 e5（n100 无） | 托管服务注册文件；e5 是 v2.3.0 残留（`127.0.0.1:49374`，pid 已死） |
| `lib/http.js` / `lib/config.js` / `lib/index.js` | 插件仓库 | Basic 头、密码字段、写回逻辑 |
# sing-box 面板（替代 NekoBox）

本地 Web 控制面板 + sing-box 内核，用来彻底替代 NekoBox 4.0.1。
起因：NekoBox 每次从订阅导入节点都会把缺失的 `REALITY short_id` 写成字符串 `"null"`，
sing-box 1.9.7 按 hex 解析 `'n'` 直接 FATAL → 代理全断（本机已复发多次）；
它的测速用的是明文 `http://cp.cloudflare.com/`，在 TUN+分流下走直连被墙 → **17 个可用节点全部显示"不可用"**；
节点失效后也不会自己换。本面板从根上避开这三个坑。

## 打开

```
http://127.0.0.1:9091
```

面板已在计划任务 `SingboxPanel` 里（登录时 + 开机时启动，最高权限）。不弹窗口。

## 现状（实测）

| 项目 | 结果 |
|---|---|
| 节点 | 17 个（订阅解析） |
| 实测延迟 | 日本东京A02/A03/A04/A05 **99–133ms**、新加坡 A02–A04 ~190ms、韩国 ~340ms、美国 A04 ~350ms |
| 自动选优 | `urltest` 每 3 分钟实测，自动落最快且失效自动漂移 |
| 直连分流 | baidu 0.1s / taobao 0.09s / bilibili 0.11s（不走代理，不烧机场流量） |
| TUN 全接管 | ✅ tun0 起来，默认路由接管，全局出口 = 节点 IP |
| DNS | TUN 模式下境外走隧道内 DoH，节点域名强制直连解析（避免死锁），实测无污染 |
| 自愈 | 内核崩溃 3s 后自动重启；连续 2 次探测失败自动重载配置 |
| Edge 兼容 | 面板是 Web 页面，和 Microsoft 账户登录**没有任何冲突**（NekoBox 的 TUN 会触发 0x800704cf） |

## 关键设计（为什么不会再坏）

1. **自己解析订阅生成配置**，`short_id` 缺失就写空串 —— 永不出现 `"null"`。
2. **订阅按 UA 取链接列表**：机场用 UA 分发格式（`v2rayN/6.42` → base64 链接；`clash` → YAML；`sing-box` → JSON）。
   面板固定用 v2rayN 的 UA，拿到原始分享链接，解析逻辑完全自己掌控。
3. **DNS 死锁防护**：所有节点服务器域名在 `dns.rules` 里**优先走直连 DNS**（`local`/`detour:bypass`）。
   否则"解析节点域名要过代理 → 代理要先连上节点 → 节点域名要解析"会成环，代理全黑。
4. **TUN 网卡残留清理**：内核被强杀会留下 wintun 适配器，下次启动报
   `Cannot create a file when that file already exists`；启动前自动清理。
5. **配置先 `check` 再应用**，写坏不会生效；失败会保留上一个可用配置。
6. **单一服务单元**：内核、dnsproxy ×2、3080 端口保留段自检，全部由面板一个进程托管。
   计划任务只剩 `SingboxPanel` 一个 —— 不会再出现"面板没起但 DNS 任务在跑"这类错配。

## 目录

```
singbox-panel/
├─ server.mjs              控制器（零依赖 Node，HTTP API + 静态服务）
├─ lib/parse.mjs           订阅/分享链接解析（vless hysteria2 trojan ss vmess tuic）
├─ lib/config.mjs          sing-box 1.9.x 配置编译（selector + urltest + 分流规则）
├─ lib/core.mjs            内核进程管理 + Clash API 客户端 + 自愈 + TUN 残留清理
├─ lib/dnsproxy.mjs        dnsproxy 双实例托管（境外 DoH / 国内 DoH）
├─ lib/presets.mjs         预设节点优先级队列（降级 + 回落 auto）
├─ public/index.html       Web UI（单文件，无外部依赖）
├─ bin/sing-box.exe        内核（sing-box 1.9.7-neko-1）
├─ bin/dnsproxy.exe        DNS 代理（AdGuard dnsproxy v0.86.0）
├─ bin/geoip.db geosite.db 分流规则库
├─ data/settings.json      设置
├─ data/subscription.json  订阅缓存（订阅挂了也能继续用）
├─ data/runtime.json       当前生效的内核配置
├─ data/blacklist.json     被拉黑的节点
├─ data/presets.json       预设节点顺序与参数
├─ logs/                   内核日志 + 面板日志
├─ start-panel.cmd         前台启动（调试用）
├─ start-panel-hidden.vbs  无窗口启动（计划任务用）
├─ install-task.ps1        注册/卸载开机自启
└─ tools/shot.mjs          UI 截图工具（CDP）
```

## 拉黑与恢复

节点行末尾 `×` = 拉黑该节点（不参与自动选优、不参与预设队列、不出现在手动切换候选里）。

**怎么找回**：节点卡片右上勾选 **「含已拉黑 (N)」** —— 被拉黑的节点会出现在列表**最上方**，
划掉名字 + 红色「已拉黑」标记 + 绿色 **「恢复」** 按钮，点一下立即放回并重建配置。

命令行同样可以：

```powershell
# 查黑名单
curl http://127.0.0.1:9091/api/blacklist

# 恢复单个（tag 或 key 都接受）
curl -X POST http://127.0.0.1:9091/api/blacklist -H "content-type: application/json" -d "{\"tag\":\"美国A2\",\"remove\":true}"

# 一键清空
curl -X POST http://127.0.0.1:9091/api/blacklist -H "content-type: application/json" -d "{\"clear\":true}"
```

黑名单 key 记的是 **`协议|服务器|端口`**（如 `vless|api-m5.ttxxvv.cn|443`），**不含 uuid/password**。
订阅重新生成时 uuid 会变，旧 key 带上它就会出现"拉黑的节点又冒出来、想恢复也匹配不上"。
旧格式（4 段）在面板启动时自动截断迁移。

## 预设节点（优先级队列）

面板里第一张卡片就是「预设节点」，语义是**有序降级**：

```
日本东京A05  →  日本东京A02  →  日本东京A04  →  日本东京A03  →  韩国A01  →  自动选优
   ↓ 不可用       ↓ 不可用        ↓ 不可用        ↓ 不可用        ↓ 不可用
   顺延下一个     顺延下一个      顺延下一个      顺延下一个      顺延下一个   回落 urltest
```

- **添加**：在下方节点行末尾点 `＋`（hover 出现）
- **排序**：每个预设行有 `↑` `↓`，或 `×` 移出
- **判定"不可用"**：探测超时 **或** 延迟超过「可用阈值」（默认 2000ms）**或** 已从订阅消失 **或** 已被拉黑
- **巡检**：默认每 45 秒一次；去掉当前钉子节点还活着的情况，每轮只花 1 次探测
- **全挂**：自动把 selector 切回 `auto`，交给 urltest 按最快选
- **手动点击节点**：会**暂停预设托管**（两套逻辑不打架），面板顶部会提示，重新勾选即可恢复

实测验证过的三条路径：

| 场景 | 结果 |
|---|---|
| 列表首位放一个失效 hy2 节点 | 自动跳过，钉住第 2 个「日本东京A02」124ms |
| 列表全换成失效节点 | `all-presets-down` → selector 回落 `auto`，出口仍正常 |
| 前两个失效、第 3 个可用 | 降级到第 3 个「日本东京A05」96ms |

数据存在 `data/presets.json`。订阅更新后节点名若变化，失效项会显示「已失效」并自动跳过，不会卡住队列。

## 服务单元（清理后只剩 1 个计划任务）


| 计划任务 | 状态 | 说明 |
|---|---|---|
| `SingboxPanel` | ✅ 唯一保留 | 登录/开机启动，最高权限，无窗口，失败每分钟重试 |

面板进程内部托管：

| 组件 | 端口 | 职责 | 取代了原来的 |
|---|---|---|---|
| sing-box 内核 | 3080 / 9090 | 代理 + TUN + 分流 | NekoBox |
| dnsproxy `dns-remote` | 127.0.0.1:53 | 境外域名走 Cloudflare DoH（经隧道） | `LocalDoH` 任务 |
| dnsproxy `dns-cn` | 127.0.0.2:53 | 国内域名走阿里 DoH（直连，NRPT 分流） | `LocalDoH-CN` 任务 |
| 端口自检 | — | 3080 落在 Windows 保留段时自动修复 | `Port3080Guard` 任务 |

已删除的计划任务：`LocalDoH`、`LocalDoH-CN`、`Port3080Guard`、`NekoBoxGuard`。
备份在 `data/backup-tasks-<时间戳>\`（含任务定义 JSON、DNS 配置、71 条 NRPT 规则）。

> NRPT 分流规则（71 条）不是计划任务，仍在注册表里，作用是让国内域名走 127.0.0.2。
> 以太网 DNS 设为 `127.0.0.1, 223.5.5.5` —— 备用那个保证面板没起来时也不至于全断网。

## 日常操作

都在网页上点：切节点、测速、带宽、更新订阅、切模式、看日志。

> **`测速` 与 `带宽` 是两件事，不能互相替代**
> - `测速` = 延迟，分两阶段跑，按钮上实时显示进度：
>   - **阶段1（初判）**：3s 超时 + 并发 10，先把"现在就能用"的节点在 ~10s 内列出来，可以立刻点选上网；
>   - **阶段2（捞回）**：只对初判失败的节点做 **3 次重试 + 3 个测速端点轮换**（gstatic / cp.cloudflare / connectivitycheck），
>     每端点 4s，消除了"并发抢占"和"单个端点被墙"造成的假红。
> - ⚠️ 内核硬限制：sing-box 1.9.x 把 Clash delay 测试超时**硬顶在 ~5s**（`timeout=20000` 实测仍在 5.0s 返回），
>   所以"加大超时"学不到东西，捞回只能靠重试次数与端点多样性。
> - 整个测速过程**不阻塞面板**：`/api/test` 立即返回（~160ms），进度由 `/api/test/status` 轮询；
>   阶段2 长测速期间照样可以点选节点并正常上网（实测 select 50ms、出口即刻切换）。
> - `带宽` = 真实吞吐：经当前节点下载 5MB 计时，输出 MB/s（≥1 优秀 / 0.3–1 可用 / <0.3 疑似限速）。
> - 实测同一订阅里存在**延迟 600ms 但只有 20–80KB/s** 的限速节点，只看延迟会把它当"可用"选上去。
> - 手动测速结果会缓存 5 分钟并优先于内核 urltest 的 history，保证列表与刚测出的结果一致。

命令行方式：

```powershell
# 启动/停止面板（唯一计划任务）
Start-ScheduledTask -TaskName SingboxPanel
Get-ScheduledTask -TaskName SingboxPanel | Select TaskName,State

# 停掉面板（内核和 dnsproxy 会一起停）
Stop-Process -Id (Get-NetTCPConnection -LocalPort 9091 -State Listen).OwningProcess -Force

# 卸载开机自启
powershell -ExecutionPolicy Bypass -File E:\works\object\singbox-panel\install-task.ps1 -Uninstall

# 重新注册（含立即启动）
powershell -ExecutionPolicy Bypass -File E:\works\object\singbox-panel\install-task.ps1 -Now
```

## 三种模式

| 模式 | 说明 | 什么时候用 |
|---|---|---|
| `system` 系统代理 | 只监听 127.0.0.1:3080，走系统代理设置的程序才走 | 需要微软账号登录、要最少干扰时 |
| `tun` TUN 全接管（默认） | 建 tun0 接管全部流量 + DNS | 日常。所有程序（含不支持代理的）都走隧道 |
| `local` 仅本地端口 | 只开 3080，不设系统代理 | 给别的程序手动指定代理 |

切换方式：面板右上角下拉框，立即生效（会重建内核，约 5–10 秒）。

## 和旧环境的关系

- **NekoBox 已停用**，`NekoBoxGuard` 计划任务已删除（它每分钟扫 NekoBox 配置，现在没意义）。
- `Port3080Guard` / `LocalDoH` / `LocalDoH-CN` 三个任务的**功能都还在，但已并入面板**，任务本身已删除。
- `E:\deep\workspace\net-diagnose\` 下的旧脚本（`fix-port-guard.ps1`、`nekobox-guard.ps1`、`install-doh.ps1` 等）
  仍保留作历史/回滚参考，但**已经没有任何计划任务引用它们**。
- 想彻底回到 NekoBox：启动 `C:\Users\horkMu\Desktop\all\nekoray\nekobox.exe`，**但必须先停面板内核**（两套 TUN 不能同时开）。
  NekoBox 的节点配置完整保留在 `C:\Users\horkMu\Desktop\all\nekoray\config\profiles`。

## 为什么 DNS 没有全部交给 sing-box

实测 sing-box 1.9.7 的 `dns.servers[].detour: proxy` 在 TUN 模式下**只对国内域名有效**：

```
Resolve-DnsName -Server 172.19.0.2（sing-box 的 TUN DNS）
  www.baidu.com   -> 223.109.82.212   ✅
  www.google.com  -> 解析失败          ❌
  github.com      -> 解析失败          ❌
```

换成 UDP `8.8.8.8`（经代理）同样失败。这是 1.9.x 的已知限制，1.10+ 才用 `route.default_domain_resolver` 修好。
所以保留本地 dnsproxy 兜住系统 DNS：境外走 Cloudflare DoH、国内走阿里 DoH（配合 71 条 NRPT 规则），
实测 `baidu 174ms / taobao 10ms / youtube 1075ms（真实 IP 142.251.x，无污染）`。


## 踩过的 TUN 坑（都已在代码里固化）

这三条是导致「Gemini 桌面版 / 部分 App 加载失败」的真凶，全部实测定位：

| # | 坑 | 症状 | 修法（已固化） |
|---|---|---|---|
| 1 | **tun0 上的 `172.19.0.2` 是坏 DNS** | sing-box 1.9.7 把它写到 TUN 接口当 DNS，但它只能解析国内域名。Windows 一旦拿它当首选 DNS，Electron 类应用就 `ERR_NAME_NOT_RESOLVED`（Gemini 日志实证：`did-fail-load: code=-105 on ogs.google.com`） | 面板启动后清一次 + **每 10 秒兜底清理**（sing-box 重建 TUN 会写回来）。系统只用 `127.0.0.1`（dnsproxy） |
| 2 | **TUN `stack: system` 会掐断 OpenSSL 客户端** | Python / Node / Electron 直连报 `SSLEOFError: UNEXPECTED_EOF` 或 `ECONNRESET`，而 curl（schannel）却正常 | 固定 `stack: gvisor`。**不要为了性能改成 system** |
| 3 | **TUN `mtu: 9000`** | 大包被丢，大证书/大响应卡住 | 固定 `mtu: 1420`（NlMtu 实测生效） |

还有一条路由问题：**Google 部分 IP 段（如 `142.251.23.94`、`192.178.226.x`）在 TUN 的 IP 分流下会被漏到直连**，
导致 `crl.pki.goog`（证书吊销检查，明文 http 80）超时 → schannel 报 `CRYPT_E_REVOCATION_OFFLINE`。
已在规则最前面加了 **Google 全家桶强制 proxy**（`.google.com .googleapis.com .pki.goog .gstatic.com .youtube.com …`）。

实测对照（同一台机器，同一节点）：

```
Python(OpenSSL) 走 TUN : gemini.google.com 200 / 827KB   accounts.google.com 200 / 952KB
Python(OpenSSL) 走 3080: gemini.google.com 200 / 827KB
curl(schannel)   走 TUN : gemini.google.com 200  ogswidget 302  crl.pki.goog 200
```

> 关于 `accounts.google.com` 用 **curl** 仍返回 000：这是 Windows schannel 独有的
> 吊销检查（OCSP 走不了 TUN 的明文 HTTP），Python / Chrome / Edge / Electron 都不受影响，可以忽略。

## 已知取舍

- 内核是 sing-box **1.9.7**（NekoBox 自带版本），不支持 1.10+ 的 `spider_x`、`hijack-dns` 等字段。
  想升级就替换 `bin/sing-box.exe` 为官方新版，`lib/config.mjs` 里字段需同步（现代版本用 `route.default_domain_resolver`）。
- TUN 模式下 `tun0` 在 Windows 里会被判 `LocalNetwork`（NCSI 探测不走 TUN），
  但系统级连通性判定以 `以太网` 为准，实测 NCSI 返回正常。
- 订阅更新会重置节点集合，被拉黑的节点按 `type|server|port|uuid` 记住，同名不同 IP 需要重新拉黑。

## 踩过的坑：内核反复重启（pre-start cache file: timeout）

**症状**：面板日志每隔 3s→30s 刷一轮，弹幕式重启

```
FATAL[0009] start service: pre-start cache file: timeout
=== 内核退出 code=1 ===
30000ms 后自动重启内核（第 N 次）
```

`/api/status` 一会儿 running 一会儿停，网络时断时续，出口 IP 时有时无。

**根因**：`data/cache.db` 是 bbolt 库，同一文件只允许**一个进程**持排他锁。面板有 8 个以上入口会调 `applyConfig()`（启动 / 重启 / 改设置 / 导入订阅 / 拉黑 / 自愈 / autoStart），旧版 `lib/core.mjs` 没有互斥：

1. 并发 start 同时 spawn 多个内核，后起的抢不到 `cache.db` 锁 → 9 秒超时 FATAL 退出；
2. `running` getter 用 `!proc.killed` 判断，`kill()` 后即使进程没死也算已停 → 不再 stop 就直接 spawn，**孤儿内核**长期占着 3080/9090 和 `cache.db`；
3. 自动重启的 `setTimeout` 没保存句柄，`stop()` 之后它照样触发，把刚手动停掉的内核又拉起来；
4. 重启计数无上限，30s 一轮无限重试。

**已固化（2026-10-31，`lib/core.mjs`）**：

- `start()/stop()` 走单一串行队列，并发请求合并（4 个并发 restart 只做 1~2 次真实启停）；
- `running` 改为 `process.kill(pid, 0)` 真实探测；
- 每次启动前 `killStrays()`：清掉所有命令行含本项目 `sing-box.exe` 的失控进程（日志会打「发现 N 个失控内核进程（PID …），正在清理」）；
- `_hardKill()`：`TerminateProcess` 后仍存活则 `taskkill /F /T /PID` 兜底并轮询确认；
- 自动重启定时器句柄化，`stop()` 时清除，回调里再校验 `_wantRun`；
- 连续失败 8 次熔断；稳定运行 60s 后计数清零；
- 启动前若 `cache.db` 仍被外部占用，日志给出告警。

**应急（面板已失去自愈能力时）**：

```powershell
Get-CimInstance Win32_Process -Filter "Name='sing-box.exe'" | Select ProcessId,CommandLine
taskkill /F /T /PID <PID>
# 能独占打开 = 锁已释放
try { $f=[IO.File]::Open('E:\works\object\singbox-panel\data\cache.db','Open','ReadWrite','None'); 'FREE'; $f.Close() } catch { 'BUSY' }
```

清干净后点面板「启动」即可，新版会自动兜底。

## 系统代理自动接管 + TUN 强杀残留修复（2026-10-31 晚）

### 1) 系统代理：原来只是"起了个端口"

旧行为：选「系统代理」只生成 `mixed 127.0.0.1:3080`，**从不写注册表**，浏览器根本不知道有代理；停内核后手动设的 `ProxyEnable=1` 也不会复位，于是报「代理服务器拒绝连接」。

现在 `lib/sysproxy.mjs` 接管：

| 动作 | 行为 |
|---|---|
| 启动（mode=system） | 写 `HKCU\...\Internet Settings`：`ProxyEnable=1`、`ProxyServer=127.0.0.1:<mixedPort>`、`ProxyOverride` 内置内网绕过（`<local>;10.*;172.16-31.*;192.168.*;*.ts.net` …），再调 wininet `InternetSetOption` 刷新，浏览器无需重启 |
| WinHTTP | `netsh winhttp import proxy source=ie` 同步一次（需管理员），覆盖系统更新/服务类客户端；失败只告警 |
| 首次接管 | 原 `ProxyEnable/ProxyServer/ProxyOverride/AutoConfigURL` + WinHTTP 状态快照到 `data/sysproxy-backup.json` |
| 停止 / 关闭面板 / 切 TUN | 按快照逐字段还原（不是无脑置 0），WinHTTP 一并 reset，然后删快照 |

实测（`ProxyOverride` 生效性）：`google.com → http://127.0.0.1:3080`、`192.168.1.10 → 直连`；停内核后 `ProxyEnable=0`、`ProxyOverride` 还原为原值 `100.114.250.40;100.*;127.*;localhost;<local>`。

> 前提：改 `HKCU` 不需要管理员；只有 WinHTTP 同步需要。非管理员运行时 WinINET 部分照常生效。

### 2) TUN 被强杀：幽灵网卡

强杀（任务管理器结束 / 面板崩溃 / `Stop-Process`）后，wintun 适配器会以 `SWD\WINTUN\{GUID}` 形式残留，状态 `Unknown`，界面里看不到但内核会撞：

```
FATAL configure tun interface: Cannot create a file when that file already exists
```

修复点：

- `CoreManager.cleanupTun()` 匹配 `*sing-tun*` / `sing-box*` / `*wintun*` 三类 FriendlyName，`pnputil /remove-device` 失败再 `/force`，并**兜底删除 `InterfaceAlias -like 'tun*'` 的孤儿路由**（强杀后路由表可能留着指向不存在接口的条目，导致整机走黑洞）；
- 调用时机从"只在 TUN 模式启动前"扩到三处：**TUN 启动前**、**暂停/停止内核后**（若上次配置含 tun）、**面板启动时无条件扫一次**（应对上次面板被强杀的场景）。

实测链路（本次验证）：

```
21:41:40  Stop-Process 强杀内核 → 退出 code=4294967295
21:41:43  自动重启前先停止清理
21:41:46  检测到残留 TUN 设备 1 个（上次内核被强杀留下），正在移除 ...
21:41:50  内核启动成功，tun0 状态 OK，默认路由回归以太网
```

切回「系统代理」后：tun0 网卡与幽灵设备计数均为 0，默认路由只剩「以太网」，系统代理重新接管。

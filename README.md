# sing-box panel

> 一个 Node 进程 + 一个 sing-box 内核：Web UI 管节点、管模式、管自愈，**零 npm 依赖**。

本地 Web 控制面板，用来替代 NekoBox 类 GUI 客户端。做它的原因是那类客户端在订阅导入和测速上有几个会反复踩的坑：

- 订阅里缺失的 `REALITY short_id` 被写成字符串 `"null"`，sing-box 按 hex 解析 `'n'` 直接 FATAL，**代理全断**；
- 测速用明文 `http://cp.cloudflare.com/`，在 TUN + 分流下走直连被墙，**所有可用节点都显示"不可用"**；
- 节点失效后不会自己换。

面板从根上避开这三点：订阅解析做规范化、测速走隧道内、urltest 周期选优 + 失效自动漂移。

## 环境要求

| 项 | 要求 | 为什么 |
|---|---|---|
| 系统 | Windows 10 / 11 | TUN 依赖 wintun；Linux/macOS 未测试 |
| Node.js | **18+** | 只用 `node:*` 原生模块，**不需要 `npm install`** |
| 权限 | 管理员 | 建 TUN 网卡、改系统代理注册表项、注册计划任务 |
| sing-box | **1.9.x** | 放 `bin/sing-box.exe`；配置由 `lib/config.mjs` 按该版本编译 |
| dnsproxy | v0.86+ | 放 `bin/dnsproxy.exe`（AdGuard dnsproxy） |

## 安装

```powershell
git clone <repo> && cd singbox-panel

# 1) 自备两个内核，放进 bin/  （仓库不带二进制）
#    bin/sing-box.exe    ← https://github.com/SagerNet/sing-box/releases
#    bin/dnsproxy.exe    ← https://github.com/AdguardTeam/dnsproxy/releases

# 2) 注册开机自启并立即启动（需要管理员终端）
powershell -ExecutionPolicy Bypass -File .\install-task.ps1 -Now

# 3) 打开面板填订阅
start http://127.0.0.1:9091
```

`bin/`、`data/`、`logs/` 都不在版本库里，首次运行自动创建。`install-task.ps1` 默认以脚本所在目录为根，整个目录搬到别处直接重跑即可。

## 实测数据

一台 Windows 机器上的真实结果（2026-10，同一份订阅、同一时间段）：

| 项目 | 结果 |
|---|---|
| 订阅解析 | 17 个节点全部导入，没有一条因字段缺失被丢 |
| 延迟分布 | 最优节点 99–133ms（亚太多地），最慢约 350ms（跨洋）；差距来自线路本身 |
| 自动选优 | `urltest` 每 3 分钟实测一次，自动落到最快节点，失效自动漂移 |
| 直连分流 | baidu 0.10s / taobao 0.09s / bilibili 0.11s，不走代理、不耗机场流量 |
| TUN 全接管 | tun0 起来后默认路由被接管，全局出口 = 节点 IP |
| DNS | TUN 模式下境外查询走隧道内 DoH，节点域名强制直连解析，实测无污染 |
| 自愈 | 内核崩溃 3s 后自动重启；连续 2 次探测失败自动重载配置 |
| 系统代理 | 切换模式时自动接管/复位注册表代理项，停内核不再残留 `ProxyEnable=1` |

## 和同类面板的关系

| 项目 | 形态 | 含内核 | 与本项目 |
|---|---|---|---|
| [s-ui](https://github.com/alireza0/s-ui) | 服务端多节点管理面 | 是（给 VPS 用） | 目标不同：它管服务器入站，本项目管本机出站 |
| [Throne / nekoray](https://github.com/throneproj/Throne) | Qt 桌面客户端 | 是 | 功能更全，但只有本机 GUI，无法远程访问 |
| [metacubexd](https://github.com/MetaCubeX/metacubexd) / [yacd](https://github.com/haishanh/yacd) | Clash 内核的 Web 面板 | **否** | 本项目自带内核守护，不用先跑一个内核 |
| 本项目 | 本机 Web UI + 内核守护 | 是 | — |

差别集中在三点：

1. **本地 Web UI** —— 用 `http://127.0.0.1:9091` 或 `http://localhost:9091` 打开。通过 SSH 转发时，在浏览器里用本机回环地址访问转发端口。
2. **零依赖单文件进程** —— `server.mjs` + `lib/*.mjs` 全部只用 `node:*` 原生模块，没有 `node_modules`；拷过去、装个 Node 就能跑。
3. **守护逻辑为 Windows 打磨** —— 内核崩溃自动重启、连续探测失败自动重载、TUN 被强杀后的幽灵网卡清理、系统代理注册表项接管与复位。

**只想在桌面上点几下就用**，Throne 更成熟、更该用它。本项目的场景是：要一个能远程访问、能塞进脚本、不引入 `node_modules` 的控制面。

## 三种模式

| 模式 | 说明 | 什么时候用 |
|---|---|---|
| `system` 系统代理 | 只监听 127.0.0.1:3080，走系统代理设置的程序才走 | 需要微软账号登录、要最少干扰时 |
| `tun` TUN 全接管（默认） | 建 tun0 接管全部流量 + DNS | 日常。所有程序（含不支持代理的）都走隧道 |
| `local` 仅本地端口 | 只开 3080，不设系统代理 | 给别的程序手动指定代理 |

面板右上角下拉框切换，立即生效（会重建内核，约 5–10 秒）。

## 与其它代理客户端共存

面板会创建 TUN 网卡并接管 DNS，**同一时刻只能有一个 TUN 客户端在工作**。切换到别的客户端（NekoBox / Clash Verge / v2rayN / sing-box 原生命令行）之前，先停掉面板内核，否则两套 TUN 会互相抢路由，典型表现是「节点能连上但打不开网页」。

```powershell
# 面板 Web UI 停不下来时的硬停办法
Stop-Process -Id (Get-NetTCPConnection -LocalPort 9091 -State Listen).OwningProcess -Force
```

面板不改动其它客户端的配置文件，订阅与节点各自独立，来回切换不会丢数据。

## 已知取舍

- 内核是 sing-box **1.9.7**，不支持 1.10+ 的 `spider_x`、`hijack-dns` 等字段。
  想升级就替换 `bin/sing-box.exe` 为官方新版，`lib/config.mjs` 里字段需同步（现代版本用 `route.default_domain_resolver`）。
- TUN 模式下 `tun0` 在 Windows 里会被判 `LocalNetwork`（NCSI 探测不走 TUN），
  但系统级连通性判定以「以太网」为准，实测 NCSI 返回正常。
- 订阅更新会重置节点集合，被拉黑的节点按 `type|server|port` 记住，同名不同 IP 需要重新拉黑。

## 目录

```
singbox-panel/
├─ server.mjs              控制器（零依赖 Node，HTTP API + 静态服务）
├─ lib/parse.mjs           订阅/分享链接解析（vless hysteria2 trojan ss vmess tuic）
├─ lib/config.mjs          sing-box 1.9.x 配置编译（selector + urltest + 分流规则）
├─ lib/core.mjs            内核进程管理 + Clash API + 自愈 + TUN 残留清理
├─ lib/dnsproxy.mjs        dnsproxy 双实例托管（境外 DoH / 国内 DoH）
├─ lib/presets.mjs         预设节点优先级队列（降级 + 回落 auto）
├─ lib/sysproxy.mjs        系统代理注册表接管与还原
├─ lib/traffic.mjs         流量统计
├─ public/index.html       Web UI（单文件，无外部依赖）
├─ bin/                    内核与规则库（不入库，自备）
├─ data/                   设置、订阅缓存、黑名单、预设（不入库）
├─ logs/                   内核日志 + 面板日志（不入库）
├─ start-panel.cmd         前台启动（调试用）
├─ start-panel-hidden.vbs  无窗口启动（计划任务用）
├─ install-task.ps1        注册/卸载开机自启
├─ tools/                  UI 截图、覆盖率探测等开发工具
└─ docs/                   设计、操作、DNS、踩坑、排查
```

## 文档

| 文档 | 内容 |
|---|---|
| [docs/design.md](docs/design.md) | 六个核心设计决策，对应六种失效模式 |
| [docs/operations.md](docs/operations.md) | 拉黑与恢复、预设队列、服务单元、测速语义、HTTP API |
| [docs/dns.md](docs/dns.md) | 为什么 DNS 没有全部交给 sing-box |
| [docs/tun-pitfalls.md](docs/tun-pitfalls.md) | DNS / 栈 / MTU 三个 TUN 坑的实测定位 |
| [docs/troubleshooting.md](docs/troubleshooting.md) | 内核反复重启、幽灵网卡、系统代理不生效 |

## License

GPL-3.0，见 [LICENSE](LICENSE)。

面板本身不分发 sing-box 与 dnsproxy 二进制，两者分别遵循各自的许可证，需自行下载。

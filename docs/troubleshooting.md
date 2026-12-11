# 故障排查

[← 返回 README](../README.md)

## 内核反复重启（`pre-start cache file: timeout`）

**症状**：面板日志每隔 3s→30s 刷一轮，弹幕式重启

```
FATAL[0009] start service: pre-start cache file: timeout
=== 内核退出 code=1 ===
30000ms 后自动重启内核（第 N 次）
```

`/api/status` 一会儿 running 一会儿停，网络时断时续，出口 IP 时有时无。

**根因**：`data/cache.db` 是 bbolt 库，同一文件只允许**一个进程**持排他锁。面板有 8 个以上入口会调
`applyConfig()`（启动 / 重启 / 改设置 / 导入订阅 / 拉黑 / 自愈 / autoStart），旧版 `lib/core.mjs` 没有互斥：

1. 并发 start 同时 spawn 多个内核，后起的抢不到 `cache.db` 锁 → 9 秒超时 FATAL 退出；
2. `running` getter 用 `!proc.killed` 判断，`kill()` 后即使进程没死也算已停 → 不再 stop 就直接 spawn，**孤儿内核**长期占着 3080/9090 和 `cache.db`；
3. 自动重启的 `setTimeout` 没保存句柄，`stop()` 之后它照样触发，把刚手动停掉的内核又拉起来；
4. 重启计数无上限，30s 一轮无限重试。

**已固化**（`lib/core.mjs`）：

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
try { $f=[IO.File]::Open('.\data\cache.db','Open','ReadWrite','None'); 'FREE'; $f.Close() } catch { 'BUSY' }
```

清干净后点面板「启动」即可，新版会自动兜底。

## TUN 被强杀：幽灵网卡

强杀（任务管理器结束 / 面板崩溃 / `Stop-Process`）后，wintun 适配器会以 `SWD\WINTUN\{GUID}` 形式残留，
状态 `Unknown`，界面里看不到但内核会撞：

```
FATAL configure tun interface: Cannot create a file when that file already exists
```

修复点：

- `CoreManager.cleanupTun()` 匹配 `*sing-tun*` / `sing-box*` / `*wintun*` 三类 FriendlyName，
  `pnputil /remove-device` 失败再 `/force`，并**兜底删除 `InterfaceAlias -like 'tun*'` 的孤儿路由**
  （强杀后路由表可能留着指向不存在接口的条目，导致整机走黑洞）；
- 调用时机从"只在 TUN 模式启动前"扩到三处：**TUN 启动前**、**暂停/停止内核后**（若上次配置含 tun）、
  **面板启动时无条件扫一次**（应对上次面板被强杀的场景）。

实测链路：

```
21:41:40  Stop-Process 强杀内核 → 退出 code=4294967295
21:41:43  自动重启前先停止清理
21:41:46  检测到残留 TUN 设备 1 个（上次内核被强杀留下），正在移除 ...
21:41:50  内核启动成功，tun0 状态 OK，默认路由回归以太网
```

切回「系统代理」后：tun0 网卡与幽灵设备计数均为 0，默认路由只剩「以太网」，系统代理重新接管。

## 系统代理不生效 / 停了还报"拒绝连接"

旧版行为：选「系统代理」只生成 `mixed 127.0.0.1:3080`，**从不写注册表**，浏览器根本不知道有代理；
停内核后手动设的 `ProxyEnable=1` 也不会复位，于是报「代理服务器拒绝连接」。

现在 `lib/sysproxy.mjs` 接管：

| 动作 | 行为 |
|---|---|
| 启动（mode=system） | 写 `HKCU\...\Internet Settings`：`ProxyEnable=1`、`ProxyServer=127.0.0.1:<mixedPort>`、`ProxyOverride` 内置内网绕过（`<local>;10.*;172.16-31.*;192.168.*;*.ts.net` …），再调 wininet `InternetSetOption` 刷新，浏览器无需重启 |
| WinHTTP | `netsh winhttp import proxy source=ie` 同步一次（需管理员），覆盖系统更新/服务类客户端；失败只告警 |
| 首次接管 | 原 `ProxyEnable/ProxyServer/ProxyOverride/AutoConfigURL` + WinHTTP 状态快照到 `data/sysproxy-backup.json` |
| 停止 / 关闭面板 / 切 TUN | 按快照逐字段还原（不是无脑置 0），WinHTTP 一并 reset，然后删快照 |

实测（`ProxyOverride` 生效性）：`google.com → http://127.0.0.1:3080`、`192.168.1.10 → 直连`；
停内核后 `ProxyEnable=0`、`ProxyOverride` 还原为原值。

> 前提：改 `HKCU` 不需要管理员；只有 WinHTTP 同步需要。非管理员运行时 WinINET 部分照常生效。

# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [1.0.0] - 2026-12-12

首个公开版本。以下按功能域归纳开发期的实现过程。

### 订阅与配置

- 自研订阅/分享链接解析，支持 `vless` / `hysteria2` / `trojan` / `ss` / `vmess` / `tuic`
- 固定用 v2rayN 的 UA 向机场取原始分享链接，避免被分发成 Clash YAML 或 sing-box JSON
- `REALITY short_id` 缺失时写空串而非 `"null"`，杜绝按 hex 解析 `'n'` 导致的 FATAL
- 配置编译为 `selector` + `urltest` + 分流规则；应用前先跑 `sing-box check`，失败保留上一份可用配置
- `enable sniff_override_destination`，降低 DNS 污染对分流的影响

### 内核守护

- `start()/stop()` 串行队列，并发请求合并
- `running` 用 `process.kill(pid, 0)` 真实探测，替代 `!proc.killed`
- 启动前 `killStrays()` 清理失控内核进程，`_hardKill()` 在 `TerminateProcess` 后兜底 `taskkill /F /T`
- 自动重启定时器句柄化，`stop()` 时清除并在回调校验 `_wantRun`
- 连续失败 8 次熔断，稳定 60s 后计数清零
- 内核重载加硬超时与分步计时，模式切换不再静默丢弃

### 测速

- 两阶段延迟测速：3s 超时 + 并发 10 初判，失败节点再做 3 次重试 × 3 个端点轮换
- 测速全程不阻塞面板，进度由 `/api/test/status` 轮询；长测速期间仍可切换节点
- 新增真实带宽测速（5MB 下载计时），弥补「延迟低但限速」的盲区

### DNS 与 TUN

- 双 dnsproxy 实例：境外走 Cloudflare DoH（经隧道），国内走阿里 DoH（直连 + NRPT 分流）
- 节点服务器域名强制直连解析，打破「解析要过代理、代理要先连节点」的环
- 清理 tun0 上被写入的 `172.19.0.2` 并每 10 秒兜底，避免 Electron 类应用 `ERR_NAME_NOT_RESOLVED`
- TUN 固定 `stack: gvisor`、`mtu: 1420`
- Google 全家桶强制 proxy，修复 `crl.pki.goog` 超时导致的 `CRYPT_E_REVOCATION_OFFLINE`

### 系统代理

- `lib/sysproxy.mjs` 接管 `HKCU\...\Internet Settings`，写入后调 wininet `InternetSetOption` 刷新
- 首次接管快照原值到 `data/sysproxy-backup.json`，停止时按快照逐字段还原
- WinHTTP 同步（`netsh winhttp import proxy source=ie`），失败只告警

### 面板 UI

- 单文件 Web UI，无外部依赖；cyber-obsidian 风格、区域徽章、节点即时搜索
- 顶栏 KPI 压缩为遥测条，流量监控独立成侧栏卡片
- 右侧栏 Tab 合并、节点排序、滚动位置保持、运行时长格式化、键盘快捷键
- 历史累计流量查看器，支持直连/代理拆分、按域名细分与搜索

### 运维

- 计划任务清理为单一 `SingboxPanel`（登录 + 开机启动，最高权限，无窗口，失败每分钟重试）
- `install-task.ps1` 默认以脚本所在目录为根，支持 `-Now` 立即启动、`-Uninstall` 卸载
- TUN 残留网卡与孤儿路由清理扩展到启动前、停止后、面板启动三个时机

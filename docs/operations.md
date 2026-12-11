# 操作手册

[← 返回 README](../README.md)

日常操作都在网页上点：切节点、测速、带宽、更新订阅、切模式、看日志。本文补命令行方式和几处容易误解的语义。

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

黑名单 key 记的是 **`协议|服务器|端口`**（如 `vless|example.node.host|443`），**不含 uuid/password**。
订阅重新生成时 uuid 会变，旧 key 带上它就会出现"拉黑的节点又冒出来、想恢复也匹配不上"。
旧格式（4 段）在面板启动时自动截断迁移。

## 预设节点（优先级队列）

面板里第一张卡片就是「预设节点」，语义是**有序降级**：

```
节点A1 → 节点A2 → 节点A3 → 节点B1 → 自动选优
  ↓不可用   ↓不可用   ↓不可用   ↓不可用
  顺延      顺延      顺延      顺延    回落 urltest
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
| 列表首位放一个失效 hy2 节点 | 自动跳过，钉住第 2 个，124ms |
| 列表全换成失效节点 | `all-presets-down` → selector 回落 `auto`，出口仍正常 |
| 前两个失效、第 3 个可用 | 降级到第 3 个，96ms |

数据存在 `data/presets.json`。订阅更新后节点名若变化，失效项会显示「已失效」并自动跳过，不会卡住队列。

## 服务单元

清理后只剩 1 个计划任务：

| 计划任务 | 状态 | 说明 |
|---|---|---|
| `SingboxPanel` | 唯一保留 | 登录/开机启动，最高权限，无窗口，失败每分钟重试 |

面板进程内部托管：

| 组件 | 端口 | 职责 |
|---|---|---|
| sing-box 内核 | 3080 / 9090 | 代理 + TUN + 分流 |
| dnsproxy `dns-remote` | 127.0.0.1:53 | 境外域名走 Cloudflare DoH（经隧道） |
| dnsproxy `dns-cn` | 127.0.0.2:53 | 国内域名走阿里 DoH（直连，NRPT 分流） |
| 端口自检 | — | 3080 落在 Windows 保留段时自动修复 |

> NRPT 分流规则（71 条）不是计划任务，在注册表里，作用是让国内域名走 127.0.0.2。
> 以太网 DNS 设为 `127.0.0.1, 223.5.5.5` —— 备用那个保证面板没起来时也不至于全断网。

## 测速与带宽：两件事，不能互相替代

- `测速` = **延迟**，分两阶段跑，按钮上实时显示进度：
  - **阶段1（初判）**：3s 超时 + 并发 10，先把"现在就能用"的节点在 ~10s 内列出来，可以立刻点选上网；
  - **阶段2（捞回）**：只对初判失败的节点做 **3 次重试 + 3 个测速端点轮换**（gstatic / cp.cloudflare / connectivitycheck），
    每端点 4s，消除了"并发抢占"和"单个端点被墙"造成的假红。
- 内核硬限制：sing-box 1.9.x 把 Clash delay 测试超时**硬顶在 ~5s**（`timeout=20000` 实测仍在 5.0s 返回），
  所以"加大超时"学不到东西，捞回只能靠重试次数与端点多样性。
- 整个测速过程**不阻塞面板**：`/api/test` 立即返回（~160ms），进度由 `/api/test/status` 轮询；
  阶段2 长测速期间照样可以点选节点并正常上网（实测 select 50ms、出口即刻切换）。
- `带宽` = **真实吞吐**：经当前节点下载 5MB 计时，输出 MB/s（≥1 优秀 / 0.3–1 可用 / <0.3 疑似限速）。
- 实测同一订阅里存在**延迟 600ms 但只有 20–80KB/s** 的限速节点，只看延迟会把它当"可用"选上去。
- 手动测速结果会缓存 5 分钟并优先于内核 urltest 的 history，保证列表与刚测出的结果一致。

## 命令行速查

```powershell
# 启动/停止面板（唯一计划任务）
Start-ScheduledTask -TaskName SingboxPanel
Get-ScheduledTask -TaskName SingboxPanel | Select TaskName,State

# 停掉面板（内核和 dnsproxy 会一起停）
Stop-Process -Id (Get-NetTCPConnection -LocalPort 9091 -State Listen).OwningProcess -Force

# 卸载开机自启
powershell -ExecutionPolicy Bypass -File .\install-task.ps1 -Uninstall

# 重新注册（含立即启动）
powershell -ExecutionPolicy Bypass -File .\install-task.ps1 -Now
```

## HTTP API

面板所有能力都走本地 HTTP，UI 只是它的消费者，脚本可直接调（默认 `127.0.0.1:9091`，无鉴权，别暴露到公网）。

| 端点 | 方法 | 用途 |
|---|---|---|
| `/api/status` | GET | 内核状态、当前节点、模式 |
| `/api/nodes` | GET | 节点列表与延迟 |
| `/api/select` | POST | 切换节点 |
| `/api/test` | POST | 启动测速，立即返回 |
| `/api/test/status` | GET | 测速进度 |
| `/api/speedtest` | POST | 带宽实测（5MB 下载计时） |
| `/api/subscribe` | POST | 按订阅地址更新 |
| `/api/import` | POST | 导入分享链接 |
| `/api/settings` | GET / POST | 读写设置（含模式切换） |
| `/api/blacklist` | GET / POST | 查看 / 恢复 / 清空黑名单 |
| `/api/presets` | GET / POST | 预设队列读写 |
| `/api/config` | GET | 当前生效的内核配置 |
| `/api/logs` | GET | 日志尾部 |
| `/api/traffic` | GET | 实时流量 |
| `/api/traffic-split` | GET | 分流命中统计 |
| `/api/exitip` | GET | 当前出口 IP |
| `/api/start` `/api/stop` `/api/restart` | POST | 内核生命周期 |

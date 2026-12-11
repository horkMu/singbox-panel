# 设计：为什么这个面板不会再坏

[← 返回 README](../README.md)

这六条是面板的核心设计决策，对应 NekoBox 类客户端的六个失效模式。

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

## 相关实现位置

| 设计 | 代码 |
|---|---|
| 订阅解析与 `short_id` 规范化 | `lib/parse.mjs` |
| 配置编译（selector / urltest / 分流规则） | `lib/config.mjs` |
| DNS 死锁防护规则 | `lib/config.mjs` |
| 内核进程管理、自愈、TUN 残留清理 | `lib/core.mjs` |
| 双 dnsproxy 托管 | `lib/dnsproxy.mjs` |
| 预设优先级队列 | `lib/presets.mjs` |

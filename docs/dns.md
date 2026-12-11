# DNS 设计：为什么没有全部交给 sing-box

[← 返回 README](../README.md)

实测 sing-box 1.9.7 的 `dns.servers[].detour: proxy` 在 TUN 模式下**只对国内域名有效**：

```
Resolve-DnsName -Server 172.19.0.2   （sing-box 的 TUN DNS）
  www.baidu.com   -> 223.109.82.212   ✅
  www.google.com  -> 解析失败          ❌
  github.com      -> 解析失败          ❌
```

换成 UDP `8.8.8.8`（经代理）同样失败。这是 1.9.x 的已知限制，1.10+ 才用 `route.default_domain_resolver` 修好。

所以面板**保留本地 dnsproxy 兜住系统 DNS**：境外走 Cloudflare DoH、国内走阿里 DoH（配合 71 条 NRPT 规则）。

实测：`baidu 174ms / taobao 10ms / youtube 1075ms`（真实 IP `142.251.x`，无污染）。

## 分工

| 查询类型 | 走哪 | 实现 |
|---|---|---|
| 国内域名 | 阿里 DoH（直连，不耗机场流量） | dnsproxy `dns-cn` @ 127.0.0.2:53 + NRPT 规则 |
| 境外域名 | Cloudflare DoH（经隧道） | dnsproxy `dns-remote` @ 127.0.0.1:53 |
| 节点服务器域名 | **强制直连解析** | `dns.rules` 优先级最高，防解析死锁 |
| 系统 DNS | 只用 127.0.0.1 | sing-box 写到 tun0 的 `172.19.0.2` 会被定时清掉（见 [TUN 坑](tun-pitfalls.md)） |

## 为什么节点域名必须直连解析

如果不做这条规则，会形成环：

```
解析节点域名 → 需要走代理 → 代理要先连上节点 → 连节点要先解析域名 → 回到第一步
```

结果是代理全黑、面板显示所有节点"不可用"。这是 `lib/config.mjs` 里 `dns.rules` 放在最前面的原因。

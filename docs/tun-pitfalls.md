# TUN 踩坑记录（都已在代码里固化）

[← 返回 README](../README.md)

这四条是导致「Gemini 桌面版 / 部分 App 加载失败」的真凶，全部实测定位。

## 三条 DNS / 栈 / MTU 坑

| # | 坑 | 症状 | 修法（已固化） |
|---|---|---|---|
| 1 | **tun0 上的 `172.19.0.2` 是坏 DNS** | sing-box 1.9.7 把它写到 TUN 接口当 DNS，但它只能解析国内域名。Windows 一旦拿它当首选 DNS，Electron 类应用就 `ERR_NAME_NOT_RESOLVED`（Gemini 日志实证：`did-fail-load: code=-105 on ogs.google.com`） | 面板启动后清一次 + **每 10 秒兜底清理**（sing-box 重建 TUN 会写回来）。系统只用 `127.0.0.1`（dnsproxy） |
| 2 | **TUN `stack: system` 会掐断 OpenSSL 客户端** | Python / Node / Electron 直连报 `SSLEOFError: UNEXPECTED_EOF` 或 `ECONNRESET`，而 curl（schannel）却正常 | 固定 `stack: gvisor`。**不要为了性能改成 system** |
| 3 | **TUN `mtu: 9000`** | 大包被丢，大证书 / 大响应卡住 | 固定 `mtu: 1420`（NlMtu 实测生效） |

## 一条路由坑

**Google 部分 IP 段**（如 `142.251.23.94`、`192.178.226.x`）在 TUN 的 IP 分流下会被漏到直连，
导致 `crl.pki.goog`（证书吊销检查，明文 http 80）超时 → schannel 报 `CRYPT_E_REVOCATION_OFFLINE`。

已在规则最前面加了 **Google 全家桶强制 proxy**（`.google.com .googleapis.com .pki.goog .gstatic.com .youtube.com …`）。

## 实测对照

同一台机器，同一节点：

```
Python(OpenSSL) 走 TUN : gemini.google.com 200 / 827KB   accounts.google.com 200 / 952KB
Python(OpenSSL) 走 3080: gemini.google.com 200 / 827KB
curl(schannel)   走 TUN : gemini.google.com 200  ogswidget 302  crl.pki.goog 200
```

> 关于 `accounts.google.com` 用 **curl** 仍返回 000：这是 Windows schannel 独有的
> 吊销检查（OCSP 走不了 TUN 的明文 HTTP），Python / Chrome / Edge / Electron 都不受影响，可以忽略。

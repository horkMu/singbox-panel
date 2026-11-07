// lib/config.mjs — 把节点数组编译成 sing-box 1.9.x 运行时配置
// 设计要点：
//   1) 每个节点一个 outbound；selector[proxy] + urltest[auto] 负责"自动选最快"
//   2) short_id 缺失一律写空串 —— 从根上避免 NekoBox 那种 "sid":"null" 崩溃
//   3) 分流：内网 / Radmin / Tailscale / 国内域名&IP 直连，其余走 proxy
//   4) TUN 与系统代理两种入站形态，可切换

const GEO_RULES = [
  // Google 全家桶强制走代理（必须排在 geoip:cn 之前）
  // TUN 模式下先按 IP 分流，Google 部分 IP 段若落到 bypass 直连就会被墙；
  // 尤其是 crl.pki.goog / ocsp.pki.goog（证书吊销检查，明文 http 80），
  // 直连超时会让 schannel（curl / PowerShell / 部分系统组件）报
  // CRYPT_E_REVOCATION_OFFLINE，表现就是 accounts.google.com "隧道通了但 TLS 过不去"。
  {
    domain_suffix: [
      '.google.com', '.googleapis.com', '.googlevideo.com', '.gstatic.com',
      '.googleusercontent.com', '.ggpht.com', '.gvt1.com', '.gvt2.com',
      '.youtube.com', '.ytimg.com', '.youtu.be', '.goog', '.pki.goog',
      '.withgoogle.com', '.google.dev', '.recaptcha.net', '.google',
    ],
    outbound: 'proxy',
  },
  // 内网 + 本地
  { domain_suffix: ['.local', '.lan', '.home.arpa', '.ts.net', '.onion'], outbound: 'bypass' },
  { ip_is_private: true, outbound: 'bypass' },
  {
    ip_cidr: [
      '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16',
      '100.64.0.0/10',   // Tailscale tailnet
      '26.0.0.0/8',      // Radmin VPN
      'fe80::/10', 'fdfd::/16', 'fc00::/7',
    ],
    outbound: 'bypass',
  },
  // 虚拟局域网/远控进程直连（避免被隧道拖慢或打洞失败）
  {
    process_name: [
      'Radmin VPN.exe', 'RvControlSvc.exe', 'tailscaled.exe', 'tailscale-ipn.exe',
      'RustDesk.exe', 'SunloginClient.exe', 'ToDesk.exe',
    ],
    outbound: 'bypass',
  },
  {
    domain: [
      '*.radminvpn.com', '*.radmin.com',
      'controlplane.tailscale.com', 'log.tailscale.io', 'login.tailscale.com', 'derp.tailscale.com',
    ],
    outbound: 'bypass',
  },
  // 【不要加 "geosite:cn + geoip:!cn => proxy" 这种兜底规则 —— 2026-11-01 实测结论】
  // 动机：Edge 组策略 secure DoH 曾把 cloud.tencent.com 解析到新加坡 43.174.251.165，
  // 命中下面的 geosite:cn 走 bypass，变成跨境直连（TLS 1.45s / TTFB 1.73s）。
  // 想用"cn 域名但 IP 非 cn 就改走代理"兜底，结果被 geoip.db 数据质量打爆：
  //   百度 223.109.82.16、网易 117.147.201.42、腾讯 39.173.121.98、阿里云 112.17.62.85
  //   全部被判成 geoip:!cn —— 一次实测有 39 条国内连接被塞进日本代理，
  //   baidu TTFB 0.096s -> 0.35s，qcloudimg 0.07s -> 1.07s，整机变慢。
  // 同理，给 dns.alidns.com / 119.29.29.29 加 ip_cidr 白名单也只是补丁：
  // 223.5.5.5 同样被判 !cn，DNS 查询一度被推进代理，导致所有 cn 域名以日本出口
  // 递归解析，反而制造出这条规则要防的问题（自激）。
  // 真正有效的修法只有一个：在客户端侧关掉 secure DoH，让它走系统 DNS(NRPT -> 127.0.0.2)。
  // 别指望把浏览器 DoH 指向国内解析器 —— Cloudflare DoH 无论从哪条出口连，
  // 对 cloud.tencent.com 都返回 43.174.251.165(SG)，实测直连其 104.16.x 亦然。
  // 国内直连
  { geosite: ['cn'], outbound: 'bypass' },
  { geoip: ['cn'], outbound: 'bypass' },
  // 广告与隐私
  { geosite: ['category-ads-all'], outbound: 'block' },
];

function tlsOf(n) {
  const tls = { enabled: true, server_name: n.sni || n.server, insecure: !!n.insecure };
  if (n.alpn) tls.alpn = String(n.alpn).split(',').map((s) => s.trim()).filter(Boolean);
  if (n.type === 'vless' && n.security === 'reality') {
    tls.utls = { enabled: true, fingerprint: n.fp || 'chrome' };
    tls.reality = {
      enabled: true,
      public_key: n.pbk,
      short_id: n.sid || '',            // 关键：空串而不是 "null"
    };
  } else if (n.type === 'vless' || n.type === 'trojan') {
    if (n.fp) tls.utls = { enabled: true, fingerprint: n.fp };
  }
  return tls;
}

function transportOf(n) {
  const net = n.network || 'tcp';
  if (net === 'ws') {
    const t = { type: 'ws', path: n.path || '/', headers: {} };
    if (n.wsHost) t.headers.Host = n.wsHost;
    return t;
  }
  if (net === 'grpc') return { type: 'grpc', service_name: n.serviceName || '' };
  if (net === 'http') return { type: 'http', path: n.path || '/' };
  return null;
}

/** 单节点 -> sing-box outbound；不支持则返回 null */
export function buildOutbound(n, tag) {
  const base = { type: n.type, tag, server: n.server, server_port: Number(n.port) };

  if (n.type === 'vless') {
    const o = { ...base, uuid: n.uuid };
    if (n.flow && n.flow !== 'none') o.flow = n.flow;
    if (n.security === 'tls' || n.security === 'reality') o.tls = tlsOf(n);
    const tr = transportOf(n);
    if (tr) o.transport = tr;
    return o;
  }
  if (n.type === 'hysteria2') {
    const o = { ...base, password: n.password, tls: tlsOf(n) };
    if (n.obfs && n.obfsPassword) o.obfs = { type: n.obfs, password: n.obfsPassword };
    if (n.up) o.up_mbps = Number(n.up);
    if (n.down) o.down_mbps = Number(n.down);
    return o;
  }
  if (n.type === 'trojan') {
    const o = { ...base, password: n.password, tls: tlsOf(n) };
    const tr = transportOf(n);
    if (tr) o.transport = tr;
    return o;
  }
  if (n.type === 'shadowsocks') {
    return { ...base, method: n.method, password: n.password };
  }
  if (n.type === 'vmess') {
    const o = { ...base, uuid: n.uuid, alter_id: n.alterId || 0, security: n.cipher || 'auto' };
    if (n.security === 'tls') o.tls = tlsOf(n);
    const tr = transportOf(n);
    if (tr) o.transport = tr;
    return o;
  }
  if (n.type === 'tuic') {
    return {
      ...base, uuid: n.uuid, password: n.password,
      congestion_control: n.congestion || 'bbr',
      udp_relay_mode: n.udpRelayMode || 'native',
      tls: tlsOf(n),
    };
  }
  return null;
}

/**
 * 生成完整 sing-box 配置
 * @param {Array} nodes  解析后的节点（含 tag）
 * @param {Object} opt   { mode:'tun'|'system'|'local', mixedPort, clashPort, tun:{...}, logLevel }
 */
export function buildConfig(nodes, opt = {}) {
  const mixedPort = opt.mixedPort || 3080;
  const clashPort = opt.clashPort || 9090;
  const mode = opt.mode || 'system';

  const outbounds = [];
  const nodeTags = [];
  for (const n of nodes) {
    const o = buildOutbound(n, n.tag);
    if (o) { outbounds.push(o); nodeTags.push(n.tag); }
  }
  if (nodeTags.length === 0) throw new Error('没有可用的节点可编译');

  // 自动选优：urltest 定期实测所有节点，自动落到最快的一个
  outbounds.push({
    type: 'urltest',
    tag: 'auto',
    outbounds: nodeTags,
    url: opt.testUrl || 'https://www.gstatic.com/generate_204',
    interval: opt.testInterval || '3m',
    tolerance: opt.tolerance ?? 50,
    idle_timeout: '30m',
  });
  // 选择器：UI 可手动指定，默认 auto（自动）
  outbounds.push({
    type: 'selector',
    tag: 'proxy',
    outbounds: ['auto', ...nodeTags],
    default: 'auto',
  });
  outbounds.push({ type: 'direct', tag: 'bypass' });
  outbounds.push({ type: 'block', tag: 'block' });

  const inbounds = [];
  if (mode === 'system' || mode === 'local' || mode === 'tun') {
    const listen = mode === 'system' ? '127.0.0.1' : '127.0.0.1';
    inbounds.push({
      type: 'mixed',
      tag: 'mixed-in',
      listen,
      listen_port: mixedPort,
      sniff: true,
      sniff_override_destination: false,
    });
  }
  if (mode === 'tun') {
    inbounds.push({
      type: 'tun',
      tag: 'tun-in',
      inet4_address: opt.tun?.cidr || '172.19.0.1/30',
      auto_route: true,
      strict_route: opt.tun?.strictRoute === true,
      stack: opt.tun?.stack || 'gvisor',   // 必须 gvisor：system 栈下 OpenSSL 类客户端会 SSLEOFError
      mtu: opt.tun?.mtu || 1420,
      sniff: true,
      sniff_override_destination: false,
    });
  }

  // 节点服务器域名：必须用"直连 DNS"解析。
  // 否则 final=remote(detour=proxy) 会造成死锁：解析节点域名要走代理 -> 代理要先连上节点 -> 节点域名要解析。
  const nodeDomains = [...new Set(
    nodes.map((n) => n.server).filter((s) => s && !/^\d+\.\d+\.\d+\.\d+$/.test(s) && !s.includes(':')),
  )];

  const dns = {
    servers: [
      { tag: 'remote', address: opt.remoteDns || 'https://1.1.1.1/dns-query', detour: 'proxy' },
      { tag: 'local', address: opt.localDns || '223.5.5.5', detour: 'bypass' },
    ],
    rules: [
      // ⚠ 这条必须在最前面：机场节点域名永远直连解析
      ...(nodeDomains.length ? [{ domain: nodeDomains, server: 'local' }] : []),
      { geosite: ['cn'], server: 'local' },
      { domain_suffix: ['.local', '.lan', '.home.arpa', '.ts.net'], server: 'local' },
      { ip_is_private: true, server: 'local' },
    ],
    // TUN 模式：境外域名走隧道内 DoH；系统代理模式：不劫持，交给系统/dnsproxy
    final: mode === 'tun' ? 'remote' : 'local',
    strategy: 'ipv4_only',
  };

  return {
    log: { level: opt.logLevel || 'info', timestamp: true },
    dns,
    inbounds,
    outbounds,
    route: {
      rules: JSON.parse(JSON.stringify(GEO_RULES)),
      final: 'proxy',
      auto_detect_interface: true,
    },
    experimental: {
      clash_api: {
        external_controller: `127.0.0.1:${clashPort}`,
        default_mode: 'rule',
      },
      cache_file: { enabled: true, path: opt.cachePath || 'data/cache.db' },
    },
  };
}

/** 给节点分配唯一 tag */
export function assignTags(nodes) {
  const used = new Map();
  const out = [];
  nodes.forEach((n, i) => {
    let base = String(n.name || `${n.type}-${n.server}`).replace(/[\r\n\t]/g, ' ').trim().slice(0, 40);
    if (!base) base = `node${i}`;
    const k = used.get(base) || 0;
    used.set(base, k + 1);
    out.push({ ...n, tag: k === 0 ? base : `${base}#${k + 1}` });
  });
  return out;
}

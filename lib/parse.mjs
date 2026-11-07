// lib/parse.mjs — 订阅解析：把机场订阅里的分享链接解析成统一的节点对象
// 零依赖。支持 vless / hysteria2(hy2) / trojan / ss / vmess / tuic。

export function b64decode(s) {
  s = String(s || '').trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64').toString('utf8');
}

function qs(url) {
  const out = {};
  const i = url.indexOf('?');
  if (i < 0) return out;
  let search = url.slice(i + 1);
  const hash = search.indexOf('#');
  if (hash >= 0) search = search.slice(0, hash);
  for (const kv of search.split('&')) {
    if (!kv) continue;
    const j = kv.indexOf('=');
    const k = j < 0 ? kv : kv.slice(0, j);
    const v = j < 0 ? '' : kv.slice(j + 1);
    out[decodeURIComponent(k)] = decodeURIComponent(v);
  }
  return out;
}

function frag(url) {
  const i = url.indexOf('#');
  return i < 0 ? '' : decodeURIComponent(url.slice(i + 1)).trim();
}

function hostPort(hostport) {
  // [v6]:port 或 host:port
  const m = String(hostport || '').match(/^\[([^\]]+)\]:(\d+)$/) || String(hostport || '').match(/^([^:]+):(\d+)$/);
  if (!m) return null;
  return { server: m[1], port: Number(m[2]) };
}

// ---- 各协议解析 ----

function parseVless(url) {
  const body = url.slice('vless://'.length);
  const at = body.lastIndexOf('@');
  if (at < 0) return null;
  const uuid = decodeURIComponent(body.slice(0, at).split('?')[0]);
  const rest = body.slice(at + 1);
  const hp = hostPort(rest.split(/[/?#]/)[0]);
  if (!hp || !uuid) return null;
  const p = qs(rest);
  return {
    type: 'vless',
    server: hp.server,
    port: hp.port,
    uuid,
    flow: p.flow || '',
    network: p.type || 'tcp',
    security: p.security || 'none',
    sni: p.sni || p.host || '',
    fp: p.fp || '',
    pbk: p.pbk || '',
    sid: p.sid || '',            // 关键：缺失就是空串，绝不写成 "null"
    spx: p.spx || '',
    path: p.path || '',
    wsHost: p.host || '',
    serviceName: p.serviceName || p.servicename || '',
    alpn: p.alpn || '',
  };
}

function parseHy2(url) {
  const body = url.slice(url.indexOf('//') + 2);
  const at = body.lastIndexOf('@');
  if (at < 0) return null;
  const auth = decodeURIComponent(body.slice(0, at).split('?')[0]);
  const rest = body.slice(at + 1);
  const hp = hostPort(rest.split(/[/?#]/)[0]);
  if (!hp) return null;
  const p = qs(rest);
  return {
    type: 'hysteria2',
    server: hp.server,
    port: hp.port,
    password: auth,
    sni: p.sni || '',
    insecure: p.insecure === '1' || p.insecure === 'true',
    obfs: p.obfs || '',
    obfsPassword: p['obfs-password'] || p['obfs_password'] || '',
    up: p.up || p.upmbps || '',
    down: p.down || p.downmbps || '',
    ports: p.mport || '',
  };
}

function parseTrojan(url) {
  const body = url.slice('trojan://'.length);
  const at = body.lastIndexOf('@');
  if (at < 0) return null;
  const password = decodeURIComponent(body.slice(0, at).split('?')[0]);
  const rest = body.slice(at + 1);
  const hp = hostPort(rest.split(/[/?#]/)[0]);
  if (!hp) return null;
  const p = qs(rest);
  return {
    type: 'trojan',
    server: hp.server,
    port: hp.port,
    password,
    sni: p.sni || '',
    insecure: p.allowInsecure === '1' || p.insecure === '1',
    network: p.type || 'tcp',
    path: p.path || '',
    wsHost: p.host || '',
  };
}

function parseSS(url) {
  let body = url.slice('ss://'.length);
  body = body.split('#')[0];
  let method = '', password = '', hp = null;
  const at = body.lastIndexOf('@');
  if (at >= 0) {
    const cred = body.slice(0, at);
    const decoded = cred.includes(':') ? decodeURIComponent(cred) : b64decode(cred);
    const c = decoded.split(':');
    method = c[0]; password = c.slice(1).join(':');
    hp = hostPort(body.slice(at + 1).split(/[/?]/)[0]);
  } else {
    const decoded = b64decode(body.split('/')[0]);
    const at2 = decoded.lastIndexOf('@');
    if (at2 < 0) return null;
    const c = decoded.slice(0, at2).split(':');
    method = c[0]; password = c.slice(1).join(':');
    hp = hostPort(decoded.slice(at2 + 1));
  }
  if (!hp || !method) return null;
  return { type: 'shadowsocks', server: hp.server, port: hp.port, method, password, plugin: '' };
}

function parseVmess(url) {
  const json = JSON.parse(b64decode(url.slice('vmess://'.length).split('#')[0]));
  if (!json.add || !json.port) return null;
  return {
    type: 'vmess',
    server: json.add,
    port: Number(json.port),
    uuid: json.id,
    alterId: Number(json.aid || 0),
    cipher: json.scy || 'auto',
    network: json.net || 'tcp',
    security: json.tls || 'none',
    sni: json.sni || json.host || '',
    path: json.path || '',
    wsHost: json.host || '',
  };
}

function parseTuic(url) {
  const body = url.slice('tuic://'.length);
  const at = body.lastIndexOf('@');
  if (at < 0) return null;
  const cred = decodeURIComponent(body.slice(0, at));
  const rest = body.slice(at + 1);
  const hp = hostPort(rest.split(/[/?#]/)[0]);
  if (!hp) return null;
  const p = qs(rest);
  const [uuid, password] = cred.split(':');
  return {
    type: 'tuic',
    server: hp.server, port: hp.port, uuid, password: password || '',
    sni: p.sni || '', alpn: p.alpn || '',
    congestion: p.congestion_control || 'bbr',
    udpRelayMode: p.udp_relay_mode || 'native',
  };
}

const PARSERS = [
  ['vless://', parseVless],
  ['hysteria2://', parseHy2],
  ['hy2://', parseHy2],
  ['trojan://', parseTrojan],
  ['ss://', parseSS],
  ['vmess://', parseVmess],
  ['tuic://', parseTuic],
];

/** 解析单条链接，返回 node 对象或 null */
export function parseLink(line) {
  const url = String(line || '').trim();
  if (!url || url.startsWith('#')) return null;
  for (const [prefix, fn] of PARSERS) {
    if (url.toLowerCase().startsWith(prefix)) {
      try {
        const n = fn(url);
        if (!n) return null;
        n.name = frag(url) || `${n.type}-${n.server}:${n.port}`;
        n.raw = url;
        return n;
      } catch { return null; }
    }
  }
  // 兜底：单行是 base64 编码的链接（混合订阅里常见）
  if (!url.includes('://') && url.length > 24 && /^[A-Za-z0-9+/=_-]+$/.test(url)) {
    try {
      const dec = b64decode(url);
      if (dec.includes('://')) return parseLink(dec);
    } catch { }
  }
  return null;
}

/** 解析整份订阅文本（自动识别 base64 还是明文） */
export function parseSubscription(text) {
  let body = String(text || '').trim();
  let decoded = '';
  // 订阅通常是整份 base64
  if (!/^[a-z0-9]+:\/\//im.test(body)) {
    try {
      const d = b64decode(body);
      if (/^[a-z0-9]+:\/\//im.test(d)) decoded = d;
    } catch { }
  }
  const src = decoded || body;
  const nodes = [];
  const seen = new Set();
  for (const line of src.split(/\r?\n/)) {
    const n = parseLink(line);
    if (!n) continue;
    const key = `${n.type}|${n.server}|${n.port}|${n.uuid || n.password || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    nodes.push(n);
  }
  return nodes;
}

/** 从订阅头信息里提取流量/到期（subscription-userinfo） */
export function parseUserInfo(header) {
  const h = String(header || '');
  const m = h.match(/upload=(\d+);\s*download=(\d+);\s*total=(\d+);\s*expire=(\d+)/i);
  if (!m) return null;
  const up = Number(m[1]), down = Number(m[2]), total = Number(m[3]), expire = Number(m[4]);
  return {
    upload: up, download: down, total, expireSec: expire,
    usedRatio: total > 0 ? (up + down) / total : 0,
    expireAt: expire > 0 ? new Date(expire * 1000).toISOString() : null,
  };
}

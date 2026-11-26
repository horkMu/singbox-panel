#!/usr/bin/env node
// server.mjs — sing-box 控制面板（零依赖 Node）
//
// 为什么自己写而不是继续用 NekoBox GUI：
//   1) NekoBox 4.0.1 每次导入订阅会把缺失的 REALITY short_id 写成字符串 "null"，
//      sing-box 1.9.7 按 hex 解析 'n' 直接 FATAL -> 代理全断（本机已复发多次）
//   2) 它的"测速"用明文 http://cp.cloudflare.com/，在 TUN+分流下走直连被墙 -> 全显示不可用（假红）
//   3) 节点失效后不会自动换节点
// 本面板的做法：自己解析订阅生成配置（short_id 缺失即空串），用 selector+urltest 让内核
// 自己测速选优，失效自动漂移；崩溃自动重启；配置先 check 再应用。

import http from 'node:http';
import https from 'node:https';
import { readFileSync, writeFileSync, existsSync, mkdirSync, createReadStream, statSync } from 'node:fs';
import { join, resolve, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec as nodeExec, execFile } from 'node:child_process';
import { networkInterfaces } from 'node:os';

import { parseSubscription, parseLink, parseUserInfo } from './lib/parse.mjs';
import { buildConfig, assignTags, buildOutbound } from './lib/config.mjs';
import { CoreManager } from './lib/core.mjs';
import { DnsProxyManager } from './lib/dnsproxy.mjs';
import { PresetManager } from './lib/presets.mjs';
import { SysProxyManager } from './lib/sysproxy.mjs';
import { TrafficSplitter } from './lib/traffic.mjs';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const BIN = join(ROOT, 'bin', 'sing-box.exe');
const DATA = join(ROOT, 'data');
const PUBLIC = join(ROOT, 'public');
const LOGS = join(ROOT, 'logs');
for (const d of [DATA, LOGS]) if (!existsSync(d)) mkdirSync(d, { recursive: true });

const SETTINGS_FILE = join(DATA, 'settings.json');
const SUBS_FILE = join(DATA, 'subscription.json');
const RUNTIME_FILE = join(DATA, 'runtime.json');

const DEFAULT_SETTINGS = {
  subUrl: '',
  subUseProxy: false,
  mode: 'system',          // system | tun | local
  mixedPort: 3080,
  clashPort: 9090,
  webPort: 9091,
  testUrl: 'https://www.gstatic.com/generate_204',
  testInterval: '3m',
  logLevel: 'info',
  autoStart: true,         // 面板启动时自动拉起内核
  autoHeal: true,          // 出现"假死"自动重载内核
  tun: { cidr: '172.19.0.1/30', mtu: 1420, stack: 'gvisor', strictRoute: false },
};

function readJson(f, def) {
  try { return JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return def; }
}
function writeJson(f, obj) {
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(obj, null, 2), 'utf8');
}

let settings = { ...DEFAULT_SETTINGS, ...readJson(SETTINGS_FILE, {}) };
if (settings.tun) settings.tun = { ...DEFAULT_SETTINGS.tun, ...settings.tun };

const core = new CoreManager({
  binPath: BIN, logDir: LOGS, clashPort: settings.clashPort,
  cachePath: join(DATA, 'cache.db'),
});
const dnsProxy = new DnsProxyManager({ binPath: join(ROOT, 'bin', 'dnsproxy.exe'), logDir: LOGS });
// 系统代理托管：mode=system 时自动写 WinINET/WinHTTP，停止时按快照还原
const sysproxy = new SysProxyManager({
  backupPath: join(DATA, 'sysproxy-backup.json'),
  push: (k, t) => core.push(k, t),
});
// 直连 / 代理 双通道流量统计：每秒读 clash API /connections 做差分，见 lib/traffic.mjs
const trafficSplit = new TrafficSplitter({
  getPort: () => settings.clashPort || 9090,
  dataFile: join(DATA, 'traffic-stats.json'),
});


let sub = readJson(SUBS_FILE, { nodes: [], updatedAt: null, userinfo: null, error: null });
// 手动测速结果缓存 map<tag,{delay,at}>：urltest 的 history 是 1 分钟一轮的内核自测，
// 用户点「测速」后列表必须立刻反映这次结果（否则会以为测速没生效），5 分钟内优先于 history。
const manualDelay = new Map();
const MANUAL_TTL = 5 * 60 * 1000;

// 阶段2 备用测速端点：单端点被墙/抖动时轮换，避免把"端点不通"误判成"节点不通"。
// 注意：sing-box 1.9.x 内核把 Clash delay 测试超时硬顶在 ~5s，所以阶段2 的"捞回"
// 手段是【多次重试 + 端点轮换】，而不是加大超时（timeout>5000 无效，实测仍在 5s 返回）。
const TEST_ENDPOINTS = [
  'https://www.gstatic.com/generate_204',
  'https://cp.cloudflare.com/generate_204',
  'https://connectivitycheck.gstatic.com/generate_204',
];

// 两阶段测速状态机（可被前端轮询，测速期间不影响选节点/上网）：
//   阶段1 fast = 短超时 + 高并发，先把"现在就能用"的名单快速给出来；
//   阶段2 slow = 只对阶段1 判死的节点做多次重试 + 端点轮换捞回，消除并发抢占/单端点被墙造成的假红。
const testState = {
  running: false, phase: 'idle', error: null,
  startedAt: 0, finishedAt: 0,
  phase1: { timeoutMs: 3000, conc: 10, total: 0, done: 0, alive: 0 },
  phase2: { timeoutMs: 4000, conc: 3, attempts: 3, pending: 0, done: 0, rescued: 0, rescuedTags: [] },
  lastResult: null,
};

async function runTestPhased() {
  const nodes = activeNodes();
  Object.assign(testState, { running: true, phase: 'phase1', error: null, startedAt: Date.now(), finishedAt: 0, lastResult: null });
  testState.phase1 = { timeoutMs: 3000, conc: 10, total: nodes.length, done: 0, alive: 0 };
  testState.phase2 = { timeoutMs: 4000, conc: 3, attempts: 3, pending: 0, done: 0, rescued: 0, rescuedTags: [] };

  const failed = [];
  const results = [];
  const stamp = () => Date.now();

  // 阶段1：短超时，尽快给出可用名单（慢节点先判死，交给阶段2 捞）
  for (let i = 0; i < nodes.length; i += testState.phase1.conc) {
    const batch = nodes.slice(i, i + testState.phase1.conc);
    await Promise.all(batch.map(async (n) => {
      const d = await core.delay(n.tag, settings.testUrl, testState.phase1.timeoutMs);
      testState.phase1.done++;
      results.push({ tag: n.tag, delay: d, phase: 1 });
      if (d == null) { failed.push(n.tag); return; }
      testState.phase1.alive++;
      manualDelay.set(n.tag, { delay: d, at: stamp(), source: 'fast' });
    }));
  }

  // 阶段2：对阶段1 判死的节点做「多次重试 + 端点轮换」捞回误判。
  // 内核对单次 delay 有 ~5s 硬顶，加大 timeout 无效，所以靠重试次数和端点多样性取胜。
  testState.phase = 'phase2';
  testState.phase2.pending = failed.length;
  const endpoints = [settings.testUrl, ...TEST_ENDPOINTS.filter((u) => u !== settings.testUrl)];
  for (let i = 0; i < failed.length; i += testState.phase2.conc) {
    const batch = failed.slice(i, i + testState.phase2.conc);
    await Promise.all(batch.map(async (tag) => {
      let d = null;
      let usedUrl = null;
      for (let k = 0; k < testState.phase2.attempts; k++) {
        const url = endpoints[k % endpoints.length];
        d = await core.delay(tag, url, testState.phase2.timeoutMs);
        if (d != null) { usedUrl = url; break; }
      }
      testState.phase2.done++;
      const hit = results.find((r) => r.tag === tag);
      if (hit) { hit.delay = d; hit.phase = 2; if (usedUrl) hit.endpoint = usedUrl; }
      if (d != null) {
        testState.phase2.rescued++;
        testState.phase2.rescuedTags.push(tag);
        manualDelay.set(tag, { delay: d, at: stamp(), source: 'slow' });
      } else {
        // 三次尝试（三个不同端点）都不通才算死
        manualDelay.set(tag, { delay: null, at: stamp(), source: 'slow' });
      }
    }));
  }

  const total = results.length;
  const alive = results.filter((r) => r.delay != null).length;
  Object.assign(testState, {
    running: false, phase: 'done', finishedAt: Date.now(),
    lastResult: { total, alive, phase1Alive: testState.phase1.alive, rescued: testState.phase2.rescued, results },
  });
}
let presets = null;   // 节点就绪后初始化（见文件末尾）
let lastSelect = 'auto';

// ---------- 订阅 ----------
function httpGet(url, { timeout = 15000, useProxy = false, viaPort = 0 } = {}) {
  return new Promise((res) => {
    let u;
    try { u = new URL(url); } catch (e) { return res({ ok: false, error: 'URL 非法' }); }
    const isHttps = u.protocol === 'https:';
    const opts = {
      method: 'GET',
      headers: { 'user-agent': 'v2rayN/6.42', accept: '*/*' },
      timeout,
    };

    const done = (r) => res(r);
    if (useProxy && viaPort) {
      // 通过本机 HTTP 代理（sing-box mixed）取订阅
      const p = http.request({
        host: '127.0.0.1', port: viaPort, method: 'GET',
        path: url, headers: { Host: u.host, 'user-agent': 'v2rayN/6.42', accept: '*/*' },
        timeout,
      }, (r) => {
        let d = '';
        r.setEncoding('utf8');
        r.on('data', (c) => (d += c));
        r.on('end', () => done({ ok: r.statusCode < 400, status: r.statusCode, text: d, headers: r.headers }));
      });
      p.on('timeout', () => { p.destroy(); done({ ok: false, error: '超时' }); });
      p.on('error', (e) => done({ ok: false, error: e.message }));
      p.end();
      return;
    }
    const mod = isHttps ? https : http;
    const req = mod.request(u, { ...opts, rejectUnauthorized: false }, (r) => {
      let d = '';
      r.setEncoding('utf8');
      r.on('data', (c) => (d += c));
      r.on('end', () => done({ ok: r.statusCode < 400, status: r.statusCode, text: d, headers: r.headers }));
    });
    req.on('timeout', () => { req.destroy(); done({ ok: false, error: '超时' }); });
    req.on('error', (e) => done({ ok: false, error: e.message }));
    req.end();
  });
}

// 真实吞吐测速：走本机 mixed 代理下载固定字节并计时。
// 为什么需要它：延迟（generate_204）只证明"通"，吞吐才决定"能不能用"——
// 实测存在 20~80KB/s 的限速节点，延迟依旧 600ms 漂亮，选上去网页能开、视频下不动。
function throughput({ bytes = 5242880, timeoutMs = 30000, viaPort = 0 } = {}) {
  return new Promise((res) => {
    const port = viaPort || settings.mixedPort || 3080;
    const t0 = Date.now();
    const args = [
      '-sS', '-o', process.platform === 'win32' ? 'NUL' : '/dev/null',
      '-m', String(Math.ceil(timeoutMs / 1000)),
      '-x', `http://127.0.0.1:${port}`,
      '-w', '%{http_code} %{size_download} %{speed_download}',
      `https://speed.cloudflare.com/__down?bytes=${bytes}`,
    ];
    execFile('curl.exe', args, { windowsHide: true, timeout: timeoutMs + 8000 }, (err, out) => {
      const [code, got, bps] = String(out || '').trim().split(/\s+/).map(Number);
      const b = Number.isFinite(got) ? got : 0;
      const speed = Number.isFinite(bps) ? bps : 0;
      res({
        ok: !err && code === 200 && b >= bytes * 0.95,
        code: Number.isFinite(code) ? code : 0,
        bytes: b,
        bps: speed,
        mbps: +(speed / 1048576).toFixed(2),
        kbps: +(speed / 1024).toFixed(0),
        ms: Date.now() - t0,
      });
    });
  });
}

async function fetchSubscription(url) {
  const r = await httpGet(url, { timeout: 20000, useProxy: settings.subUseProxy && core.running, viaPort: settings.mixedPort });
  if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}` };
  const nodes = parseSubscription(r.text);
  if (!nodes.length) {
    const head = String(r.text || '').trim().slice(0, 120);
    let why = '订阅里没有解析出节点（内容为空或格式不支持）';
    if (/^mixed-port|^proxies:/m.test(head)) why = '订阅返回的是 Clash YAML 格式（机场按 UA 分发），请勿用 clash 的 UA 请求';
    else if (/^\{/.test(head)) why = '订阅返回的是 sing-box JSON 配置，本面板需要分享链接或 base64 链接列表';
    else if (/STATUS=|流量|到期/i.test(head)) why = '订阅返回的是流量信息页，而非节点列表';
    return { ok: false, error: why, preview: head };
  }
  return { ok: true, nodes, userinfo: parseUserInfo(r.headers?.['subscription-userinfo']) };
}

// ---------- 配置编译 ----------
const NODE_BLACKLIST_FILE = join(DATA, 'blacklist.json');

// 黑名单 key 只按 协议|服务器|端口 记：订阅重新生成时 uuid/password 会变，
// 带上它们会导致"拉黑的节点又冒出来"（恢复不了的另一种表现）。
function nodeKey(n) { return `${n.type}|${n.server}|${n.port}`; }

// 兼容旧格式（type|server|port|uuid）-> 截断成 3 段
function normalizeBlacklist(arr) {
  const out = [];
  for (const raw of Array.isArray(arr) ? arr : []) {
    const p = String(raw || '').split('|');
    if (p.length >= 3 && p[0] && p[1] && p[2]) out.push(`${p[0]}|${p[1]}|${p[2]}`);
  }
  return [...new Set(out)];
}

let blacklist = normalizeBlacklist(readJson(NODE_BLACKLIST_FILE, []));
writeJson(NODE_BLACKLIST_FILE, blacklist);

function allNodesTagged() { return assignTags(sub.nodes); }

function activeNodes() {
  const bl = new Set(blacklist);
  return assignTags(sub.nodes.filter((n) => !bl.has(nodeKey(n))));
}

/** 被拉黑的节点（tag 与正常列表同一套生成规则，可据此恢复） */
function blacklistedNodes() {
  const bl = new Set(blacklist);
  return allNodesTagged()
    .filter((n) => bl.has(nodeKey(n)))
    .map((n) => ({
      tag: n.tag, name: n.name, type: n.type,
      server: n.server, port: n.port, raw: n.raw,
      blacklisted: true, key: nodeKey(n),
    }));
}


// 预设节点优先级（首选列表 -> 逐个降级 -> 全挂回落 auto）
presets = new PresetManager({
  core,
  dataFile: join(DATA, 'presets.json'),
  getNodes: activeNodes,
  testUrl: settings.testUrl,
});

function compile() {
  const nodes = activeNodes();
  if (!nodes.length) throw new Error('没有可编译的节点，请先更新订阅');
  return buildConfig(nodes, {
    mode: settings.mode,
    mixedPort: settings.mixedPort,
    clashPort: settings.clashPort,
    testUrl: settings.testUrl,
    testInterval: settings.testInterval,
    logLevel: settings.logLevel,
    tun: settings.tun,
    cachePath: join(DATA, 'cache.db'),
  });
}

async function applyConfig() {
  // 分步计时：卡在哪一步必须能从日志读出来（2026-11-27 那次自愈有 653s 完全无日志）
  const marks = [];
  const step = async (label, fn) => {
    const t0 = Date.now();
    try { return await fn(); }
    finally { marks.push(`${label} ${((Date.now() - t0) / 1000).toFixed(1)}s`); }
  };
  try {
    await step('ensurePortFree', () => ensurePortFree(settings.mixedPort));
    const cfg = compile();
    await step('writeRuntime', async () => writeJson(RUNTIME_FILE, cfg));
    await step('core.start', () => core.start(RUNTIME_FILE, cfg));
    // 内核刚起来时 selector 是空的：预设托管优先，其次恢复上次手动选择
    setTimeout(() => { cleanTunDns().catch(() => { }); }, 6000);
    if (presets && presets.state.enabled) {
      setTimeout(() => { presets.tick().catch(() => { }); }, 1200);
    } else if (lastSelect && lastSelect !== 'auto') {
      setTimeout(() => core.select('proxy', lastSelect).catch(() => { }), 800);
    }
    // 系统代理：system 模式自动写入 WinINET（+WinHTTP），其它模式撤掉避免残留
    await step('sysproxy', async () => {
      try {
        if (settings.mode === 'system') await sysproxy.enable(settings.mixedPort);
        else if (sysproxy.server || existsSync(join(DATA, 'sysproxy-backup.json'))) await sysproxy.disable();
      } catch (e) { core.push('warn', `系统代理设置失败: ${e.message}`); }
    });
    return core.status();
  } finally {
    core.push('info', `[stage] applyConfig mode=${settings.mode} | ${marks.join(' | ')}`);
  }
}

// 后台重载：订阅更新/节点导入后不要卡住 HTTP 请求。
// 内核重载在本机要 60~90s（killStrays → 等 cache.db 锁 → 移除残留 TUN → TUN 重新初始化），
// 在请求里同步 await 会让前端按钮一直停在 "…"。这里去抖后异步执行，请求立即返回。
let reloadTimer = null;
function scheduleReload(why = '') {
  if (reloadTimer) return;
  reloadTimer = setTimeout(async () => {
    reloadTimer = null;
    try { await applyConfigOnce(why); } catch { }
  }, 300);
}

// 并发保护：同一时刻只允许一次内核重载。
// 两次 applyConfig 交叉执行会互踩（ensurePortFree/killStrays/cleanupTun/TUN 重建），
// 结果是内核半死、端口占住、面板看起来"卡住"。重复请求复用同一个 in-flight Promise。
let applyInflight = null;
// 在一次重载进行中被请求、但还没真正落地的模式。
// 原实现里 applyInflight 复用会让新的 mode 静默丢弃：settings.json 已改成 system，
// runtime.json / 实际内核还跑着旧模式（2026-11-27 00:25 就是这个状态，用户以为切了其实没切）。
let pendingMode = null;

function applyConfigOnce(why = '重载') {
  if (applyInflight) {
    core.push('warn', `内核重载已在进行中，本次「${why}」复用同一次操作`);
    return applyInflight;
  }
  const t0 = Date.now();
  applyInflight = applyConfig()
    .then((st) => {
      core.push('info', `内核重载完成（${why}，${((Date.now() - t0) / 1000).toFixed(1)}s）`);
      return st;
    })
    .catch((e) => {
      core.push('warn', `内核重载失败（${why}）: ${e.message}`);
      throw e;
    })
    .finally(() => {
      applyInflight = null;
      const queued = pendingMode;
      pendingMode = null;
      if (queued) {
        core.push('info', `补跑一次重载以应用模式「${queued}」`);
        applyConfigOnce(`应用模式 ${queued}`).catch(() => { });
      }
    });
  return applyInflight;
}
const applyBusy = () => !!applyInflight;

// ---------- 端口保留段自检（接管原 Port3080Guard 计划任务） ----------
function execCmd(cmd) {
  return new Promise((res) => {
    nodeExec(cmd, { windowsHide: true, timeout: 30000 }, (err, out) => res({ ok: !err, out: String(out || '') }));
  });
}

function parseExcludedRanges(text) {
  const ranges = [];
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^\s*(\d{2,5})\s+(\d{2,5})\s*$/);
    if (m) ranges.push([Number(m[1]), Number(m[2])]);
  }
  return ranges;
}

/** 端口落在 Windows 保留段（Hyper-V / WSL 的 winnat 预留）时自动修复 */
async function ensurePortFree(port) {
  const r = await execCmd('netsh interface ipv4 show excludedportrange protocol=tcp');
  const hit = parseExcludedRanges(r.out).find(([a, b]) => port >= a && port <= b);
  if (!hit) return { ok: true };
  core.push('warn', `端口 ${port} 落在 Windows 保留段 ${hit[0]}-${hit[1]}，尝试自动修复`);
  await execCmd('netsh int ipv4 set dynamic tcp start=49152 num=16384');
  await execCmd('netsh int ipv6 set dynamic tcp start=49152 num=16384');
  await execCmd('net stop winnat /y');
  await execCmd('net start winnat');
  await new Promise((res) => setTimeout(res, 2000));
  const r2 = await execCmd('netsh interface ipv4 show excludedportrange protocol=tcp');
  const still = parseExcludedRanges(r2.out).find(([a, b]) => port >= a && port <= b);
  if (!still) { core.push('info', `端口 ${port} 已释放`); return { ok: true, fixed: true, range: hit }; }
  core.push('error', `端口 ${port} 仍在保留段 ${still[0]}-${still[1]}，需要手动处理`); 
  return { ok: false, range: still };
}

/**
 * 清除 tun0 上的 DNS。
 * sing-box 1.9.7 会把 172.19.0.2 写到 TUN 接口上，但它在这个地址上**解析不了境外域名**
 * （实测 baidu/taobao 正常，google/github/accounts/ogs 全空）。系统一旦把它当首选 DNS，
 * Electron 类应用（Gemini 桌面版、VS Code 等）就会 ERR_NAME_NOT_RESOLVED -> "出了点问题"。
 * 所以每次内核起来后都把它清掉，让系统只用 127.0.0.1（dnsproxy）。
 */
async function cleanTunDns() {
  const r = await execCmd('powershell -NoProfile -NonInteractive -Command "(Get-DnsClientServerAddress -InterfaceAlias \'tun0\' -AddressFamily IPv4 -ErrorAction SilentlyContinue).ServerAddresses -join \',\'"');
  const addrs = String(r.out || '').trim();
  if (!addrs) return false;
  await execCmd('powershell -NoProfile -NonInteractive -Command "Set-DnsClientServerAddress -InterfaceAlias \'tun0\' -ResetServerAddresses -ErrorAction SilentlyContinue"');
  core.push('warn', `已清除 tun0 上的无效 DNS ${addrs}（sing-box 1.9.7 在 TUN DNS 上解析不了境外域名）`);
  return true;
}

// ---------- 健康检查 / 自愈 ----------
let healTimer = null;
let healFails = 0;
let lastExitIp = null;

async function probeExit() {
  if (!core.running) return { ok: false, reason: 'kernel-down' };
  const d = await core.delay('proxy', settings.testUrl, 6000);
  return { ok: d != null, delay: d, reason: d == null ? 'no-delay' : 'ok' };
}

async function healTick() {
  if (!core.running) return;
  try { await cleanTunDns(); } catch { }
  if (!settings.autoHeal) return;
  if (applyBusy()) { core.push('info', '健康检查跳过：内核重载正在进行中'); return; }
  const p = await probeExit();
  if (p.ok) { healFails = 0; return; }
  healFails++;
  const st = core.status();
  core.push('warn', `健康检查失败 ${healFails}/2 (${p.reason}) kernel=pid ${st.pid ?? '-'} uptime=${st.uptimeSec}s restarts=${st.restarts}`);
  if (healFails < 2) return;
  healFails = 0;
  core.push('warn', '连续失败 -> 自动重载内核');
  try { await applyConfigOnce('自愈'); core.push('info', '自愈完成'); }
  catch (e) { core.push('error', `自愈失败: ${e.message}`); }
}

let tunDnsTimer = null;
function startTunDnsTimer() {
  if (tunDnsTimer) clearInterval(tunDnsTimer);
  // 20 秒一次：sing-box 重建 TUN / 网卡重新枚举都会把 172.19.0.2 写回来。
  // 原来写成 10000（注释却说 20 秒），高频起 powershell 会与内核初始化抢 CPU。
  tunDnsTimer = setInterval(() => {
    if (core.running) cleanTunDns().catch(() => { });
  }, 20000);
  if (tunDnsTimer.unref) tunDnsTimer.unref();
}

function startHealTimer() {
  if (healTimer) clearInterval(healTimer);
  // 30 秒一探：TUN 模式下内核假死 = 整机断网，连续 2 次失败才自愈，
  // 60s 周期意味着最长 2 分钟断网才动，用户感知就是"突然不能用"。
  healTimer = setInterval(() => { healTick().catch(() => { }); }, 30000);
}

// ---------- HTTP 工具 ----------
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((res) => {
    const chunks = [];
    let len = 0;
    req.on('data', (c) => {
      chunks.push(c); len += c.length;
      if (len > limit) req.destroy();
    });
    req.on('end', () => {
      // 必须先 Buffer.concat 再整体按 utf8 解码：逐 chunk 转字符串会把中文切成乱码
      const raw = Buffer.concat(chunks).toString('utf8');
      try { res(raw ? JSON.parse(raw) : {}); } catch { res({}); }
    });
  });
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/' || p === '') p = '/index.html';
  const file = join(PUBLIC, p.replace(/^\/+/, ''));
  if (!file.startsWith(PUBLIC) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('404'); return;
  }
  res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream' });
  createReadStream(file).pipe(res);
}

// ---------- 路由 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const path = url.pathname;
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  try {
    if (!path.startsWith('/api/')) return serveStatic(req, res);

    // ---- 状态 ----
    if (path === '/api/status') {
      const st = core.status();
      const nodes = activeNodes();
      let proxyNow = null, curDelay = null, proxySel = null;
      if (st.running) {
        const ps = await core.proxies();
        if (ps) {
          proxySel = ps['proxy']?.now || null;
          const autoNow = ps['auto']?.now || null;
          proxyNow = proxySel === 'auto' ? autoNow : proxySel;
          const t = proxyNow ? ps[proxyNow] : null;
          curDelay = t?.history?.length ? t.history[t.history.length - 1].delay : null;
        }
      }
      return sendJson(res, 200, {
        settings, status: st, nodeCount: nodes.length,
        subUpdatedAt: sub.updatedAt, subError: sub.error, userinfo: sub.userinfo,
        current: proxyNow, proxySel, autoNow: proxyNow, currentDelay: curDelay, lastExitIp,
        dns: dnsProxy.status(),
        sysproxy: await sysproxy.status(),
        presets: presets ? presets.status() : null,
        blacklist: blacklist.length,
        isAdmin: await isAdmin(),
        panelPort: settings.webPort,
      });
    }

    // ---- 节点列表 + 延迟 ----
    if (path === '/api/nodes') {
      const nodes = activeNodes();
      let ps = null;
      if (core.running) ps = await core.proxies();
      const proxySel = ps && ps['proxy'] ? ps['proxy'].now : null;
      const autoNow = ps && ps['auto'] ? ps['auto'].now : null;
      const effective = proxySel === 'auto' ? autoNow : proxySel;
      const list = nodes.map((n) => {
        const t = ps ? ps[n.tag] : null;
        const hist = t?.history || [];
        const last = hist.length ? hist[hist.length - 1] : null;
        // 手动测速（5 分钟内）优先于内核 urltest 的历史，避免"刚测完 18 个可用、列表还显示 14"
        const m = manualDelay.get(n.tag);
        const delay = (m && Date.now() - m.at < MANUAL_TTL) ? m.delay : (last ? last.delay : null);
        return {
          tag: n.tag, name: n.name, type: n.type, server: n.server, port: n.port,
          raw: n.raw,
          delay,
          // 3000ms 以上基本等于不可用（实测这类节点页面都打不开），不再当成"可用"
          alive: delay != null && delay > 0 && delay < 3000,
          selected: effective === n.tag,
          inAuto: !!(ps && ps['auto'] && (ps['auto'].all || []).includes(n.tag)),
        };
      });
      return sendJson(res, 200, {
        nodes: list,
        blacklisted: blacklistedNodes(),
        auto: proxySel === 'auto' ? autoNow : null,
        proxySel, effective,
      });
    }

    // ---- 订阅 ----
    if (path === '/api/subscribe' && req.method === 'POST') {
      const { url: subUrl } = await readBody(req);
      const target = (subUrl || settings.subUrl || '').trim();
      if (!target) return sendJson(res, 400, { ok: false, error: '未设置订阅地址' });
      const r = await fetchSubscription(target);
      if (!r.ok) { sub.error = r.error; writeJson(SUBS_FILE, sub); return sendJson(res, 200, { ok: false, error: r.error }); }
      sub = { nodes: r.nodes, updatedAt: new Date().toISOString(), userinfo: r.userinfo, error: null, url: target };
      settings.subUrl = target;
      writeJson(SUBS_FILE, sub);
      writeJson(SETTINGS_FILE, settings);
      const reloading = !!core.running;
      if (reloading) scheduleReload('订阅更新');
      return sendJson(res, 200, { ok: true, count: r.nodes.length, userinfo: r.userinfo, reloading });
    }

    // ---- 手动导入链接 ----
    if (path === '/api/import' && req.method === 'POST') {
      const { text } = await readBody(req);
      const nodes = parseSubscription(text || '');
      const extra = String(text || '').split(/\r?\n/).map(parseLink).filter(Boolean);
      const all = nodes.length ? nodes : extra;
      if (!all.length) return sendJson(res, 200, { ok: false, error: '没有解析出节点' });
      sub.nodes = all;
      sub.updatedAt = new Date().toISOString();
      sub.error = null;
      writeJson(SUBS_FILE, sub);
      const reloading = !!core.running;
      if (reloading) scheduleReload('节点导入');
      return sendJson(res, 200, { ok: true, count: all.length, reloading });
    }

    // ---- 启停 ----
    // 启动/切换模式在本机要 60~90s（TUN 初始化 + geoip/geosite + cache 锁），
    // 同步 await 会让前端一直转圈，所以立即返回 {starting:true}，由前端轮询 /api/status 到就绪。
    if (path === '/api/start' && req.method === 'POST') {
      const b = await readBody(req);
      const reused = applyBusy();
      // 上一次重载还没落地时的 mode 变更不能丢：挂到 pendingMode，等 in-flight 结束后补跑
      if (reused && b.mode && b.mode !== settings.mode) pendingMode = b.mode;
      if (b.mode) settings.mode = b.mode;
      if (b.mixedPort) settings.mixedPort = Number(b.mixedPort);
      writeJson(SETTINGS_FILE, settings);
      applyConfigOnce('启动/切换模式').then(() => startHealTimer()).catch(() => { });
      return sendJson(res, 200, { ok: true, starting: true, reloading: true, reused, queued: reused && !!pendingMode });
    }
    if (path === '/api/stop' && req.method === 'POST') {
      await core.stop();
      // 停内核必须同时撤掉系统代理，否则浏览器会报"代理服务器拒绝连接"
      try { await sysproxy.disable(); } catch (e) { core.push('warn', `系统代理还原失败: ${e.message}`); }
      return sendJson(res, 200, { ok: true, sysproxy: await sysproxy.status() });
    }
    if (path === '/api/restart' && req.method === 'POST') {
      const reused = applyBusy();
      applyConfigOnce('重载配置').catch(() => { });
      return sendJson(res, 200, { ok: true, reloading: true, reused });
    }

    // ---- 切换节点 ----
    if (path === '/api/select' && req.method === 'POST') {
      const { name } = await readBody(req);
      if (!name) return sendJson(res, 400, { ok: false, error: '缺少 name' });
      const r = await core.select('proxy', name);
      if (r.ok) {
        lastSelect = name;
        // 手动点了节点就以手动为准，退出预设托管（避免两套逻辑打架）
        if (presets && presets.state.enabled) {
          presets.update({ enabled: false });
          core.push('info', `手动选择 ${name}，预设托管已暂停（可在面板重新开启）`);
        }
      }
      return sendJson(res, 200, { ok: r.ok, error: r.ok ? null : r.body, presetDisabled: r.ok && !!(presets && !presets.state.enabled) });
    }

    // ---- 测速（两阶段，异步：立即返回，前端轮询进度；测速期间选节点/上网不受影响）----
    if (path === '/api/test' && req.method === 'POST') {
      if (!core.running) return sendJson(res, 200, { ok: false, error: '内核未运行' });
      if (applyBusy()) return sendJson(res, 200, { ok: false, error: '内核正在重载，请等重载完成后再测速' });
      if (testState.running) return sendJson(res, 200, { ok: true, alreadyRunning: true, state: testState });
      runTestPhased().catch((e) => {
        Object.assign(testState, { running: false, phase: 'error', error: String(e?.message || e), finishedAt: Date.now() });
      });
      return sendJson(res, 200, { ok: true, started: true, state: testState });
    }
    // 进度轮询：阶段1 结束即可用；阶段2 边跑边回填
    if (path === '/api/test/status') {
      return sendJson(res, 200, { ok: true, state: testState });
    }

    // ---- 带宽测速（真实吞吐，不是延迟）----
    // body: { tag?: string, bytes?: number }；不传 tag 测当前选中节点，传 tag 则临时切换后还原
    if (path === '/api/speedtest' && req.method === 'POST') {
      if (!core.running) return sendJson(res, 200, { ok: false, error: '内核未运行' });
      if (applyBusy()) return sendJson(res, 200, { ok: false, error: '内核正在重载，请等重载完成后再测速' });
      const b = await readBody(req);
      const tag = typeof b.tag === 'string' ? b.tag.trim() : '';
      const bytes = Math.max(524288, Math.min(52428800, Number(b.bytes) || 5242880));
      let prev = null;
      try {
        if (tag) {
          const ps = await core.proxies();
          prev = ps && ps['proxy'] ? ps['proxy'].now : null;
          if (prev && prev !== tag) {
            const sel = await core.select('proxy', tag);
            if (!sel.ok) return sendJson(res, 200, { ok: false, error: '切换节点失败：' + (sel.body?.message || sel.body || '未知') });
          }
        }
        const r = await throughput({ bytes });
        return sendJson(res, 200, { ...r, tag: tag || prev, bytes });
      } finally {
        // 必还原：带宽测试只是采样，不该改变用户当前选择
        if (prev && tag && prev !== tag) await core.select('proxy', prev).catch(() => { });
      }
    }

    // ---- 预设节点优先级 ----
    if (path === '/api/presets' && req.method === 'GET') {
      return sendJson(res, 200, presets.snapshot());
    }
    if (path === '/api/presets' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.action === 'tick') {
        if (applyBusy()) return sendJson(res, 200, { ok: false, error: '内核正在重载，稍后再巡检', snapshot: presets.snapshot() });
        const r = await presets.tick(true);
        return sendJson(res, 200, { ok: true, result: r, snapshot: presets.snapshot() });
      }
      const snap = presets.update(b);
      presets.testUrl = settings.testUrl;
      const what = [];
      if (Array.isArray(b.list)) what.push('list=' + JSON.stringify(b.list));
      if (typeof b.enabled === 'boolean') what.push('enabled=' + b.enabled);
      if (b.checkSec) what.push('checkSec=' + b.checkSec);
      if (b.maxDelay) what.push('maxDelay=' + b.maxDelay);
      if (what.length) core.push('info', '预设变更: ' + what.join(' '));
      return sendJson(res, 200, { ok: true, snapshot: snap });
    }

    // ---- 拉黑 / 恢复 ----
    if (path === '/api/blacklist' && req.method === 'POST') {
      const { tag, key, remove, clear } = await readBody(req);

      // 一键清空
      if (clear) {
        blacklist = [];
        writeJson(NODE_BLACKLIST_FILE, blacklist);
        if (core.running) applyConfigOnce('清空黑名单').catch(() => { });
        return sendJson(res, 200, { ok: true, blacklist: 0, cleared: true, reloading: core.running });
      }

      // tag 与 key 都接受：tag 来自界面，key 是存储用的稳定标识
      let k = key && key.split('|').length >= 3 ? key : null;
      if (!k) {
        const n = allNodesTagged().find((x) => x.tag === tag);
        if (!n) return sendJson(res, 404, { ok: false, error: '节点不存在: ' + tag });
        k = nodeKey(n);
      }
      if (remove) blacklist = blacklist.filter((x) => x !== k);
      else if (!blacklist.includes(k)) blacklist.push(k);
      blacklist = normalizeBlacklist(blacklist);
      writeJson(NODE_BLACKLIST_FILE, blacklist);
      // 拉黑/恢复要重建配置（出站列表变了），同样后台执行，避免请求卡 60~90s
      if (core.running) applyConfigOnce(remove ? '恢复节点' : '拉黑节点').catch(() => { });
      return sendJson(res, 200, { ok: true, blacklist: blacklist.length, key: k, removed: !!remove, reloading: core.running });
    }
    // ---- 黑名单查询 ----
    if (path === '/api/blacklist') {
      return sendJson(res, 200, { count: blacklist.length, items: blacklistedNodes() });
    }

    // ---- 日志 ----
    if (path === '/api/logs') {
      const n = Number(url.searchParams.get('n') || 150);
      return sendJson(res, 200, { logs: core.logs(n), status: core.status() });
    }

    // ---- 出口 IP（真实探测：经 mixed 端口去访问）----
    if (path === '/api/exitip') {
      if (!core.running) return sendJson(res, 200, { ok: false, error: '内核未运行' });
      const r = await httpGet('http://api.ipify.org/', { timeout: 10000, useProxy: true, viaPort: settings.mixedPort });
      if (r.ok) { lastExitIp = (r.text || '').trim(); return sendJson(res, 200, { ok: true, ip: lastExitIp }); }
      return sendJson(res, 200, { ok: false, error: r.error || '代理不通' });
    }

    // ---- 实时流量 ----
    // 注意：sing-box 的 clash /traffic 返回的是**裸 JSON 行**（不是 SSE 格式），
    // 浏览器 EventSource 只认 "data:" 前缀，所以这里必须逐行包装成 SSE。
    if (path === '/api/traffic') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      const up = http.request({
        host: '127.0.0.1', port: settings.clashPort, path: '/traffic', method: 'GET',
        headers: { accept: 'text/event-stream' },
      }, (r2) => {
        r2.setEncoding('utf8');
        let buf = '';
        r2.on('data', (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            try {
              if (line.startsWith('data:')) res.write(line + '\n\n');
              else if (line.startsWith('{')) res.write('data: ' + line + '\n\n');   // 裸 JSON -> SSE
              // 忽略 event:/id:/retry: 之类
            } catch { }
          }
        });
        r2.on('end', () => { try { res.end(); } catch { } });
        r2.on('error', () => { try { res.end(); } catch { } });
      });
      up.on('error', () => { try { res.end(); } catch { } });
      req.on('close', () => { try { up.destroy(); } catch { } });
      up.end();
      return;
    }

    // ---- 直连 / 代理 分道流量（SSE，每秒一帧）----
    // total = 直连 + 代理 + 其它；today = 按日累计（落盘 data/traffic-stats.json）；top = 上一秒最活跃连接
    if (path === '/api/traffic-split') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      const send = (snap) => { try { res.write('data: ' + JSON.stringify(snap) + '\n\n'); } catch { } };
      send(trafficSplit.snapshot());
      const off = trafficSplit.subscribe(send);
      req.on('close', off);
      req.on('error', off);
      trafficSplit.start();
      return;
    }

    // ---- 设置 ----
    if (path === '/api/settings' && req.method === 'POST') {
      const b = await readBody(req);
      const before = JSON.stringify(settings);
      settings = { ...settings, ...b };
      if (b.tun) settings.tun = { ...DEFAULT_SETTINGS.tun, ...b.tun };
      writeJson(SETTINGS_FILE, settings);
      const changed = JSON.stringify(settings) !== before;
      // 设置变更要重建内核配置：后台执行 + reloading 标记，前端据此轮询到就绪
      const reloading = changed && core.running;
      if (reloading) applyConfigOnce('设置变更').catch(() => { });
      return sendJson(res, 200, { ok: true, settings, reloaded: reloading, reloading });
    }
    if (path === '/api/settings') return sendJson(res, 200, { settings });

    // ---- 生成预览（调试用）----
    if (path === '/api/config') {
      try { return sendJson(res, 200, { ok: true, config: compile() }); }
      catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
    }

    return sendJson(res, 404, { ok: false, error: 'unknown api' });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: String(e?.message || e) });
  }
});

// ---------- 管理员检测 ----------
function isAdmin() {
  return new Promise((res) => {
    nodeExec('net session', { windowsHide: true }, (err) => res(!err));
  });
}

// ---------- 启动 ----------
const PORT = Number(process.env.PANEL_PORT || settings.webPort || 9091);
server.listen(PORT, '127.0.0.1', async () => {
  console.log(`\n  sing-box 面板: http://127.0.0.1:${PORT}\n`);
  startHealTimer();
  startTunDnsTimer();
  // 常驻采样：即使没人开面板也持续累计"今日 直连/代理"，否则关页面就断档
  try { trafficSplit.start(); } catch { }
  try { presets.start(); } catch { }
  // 上次可能是被强杀退出的（任务管理器结束 / 崩溃）：先清残留 wintun 设备与路由，
  // 否则 TUN 模式下次启动会 FATAL "Cannot create a file when that file already exists"
  try {
    if (await core.cleanupTun('tun0')) console.log('  已清理上次残留的 TUN 设备/路由');
  } catch { }
  // dnsproxy 与内核同生命周期：一起起、一起停（取代原 LocalDoH / LocalDoH-CN 计划任务）
  try {
    const d = await dnsProxy.start();
    if (d.ok) console.log('  dnsproxy 已启动: ' + d.started.join(', '));
  } catch (e) {
    console.log('  dnsproxy 启动失败: ' + e.message);
  }
  if (settings.autoStart && sub.nodes.length) {
    try {
      await applyConfigOnce('开机自动启动');
      console.log('  内核已启动（自动）');
    } catch (e) {
      console.log('  自动启动失败: ' + e.message);
    }
  }
});

async function shutdown() {
  try { trafficSplit.stop(); } catch { }
  try { await sysproxy.disable(); } catch { }
  try { await core.stop(); } catch { }
  try { await dnsProxy.stop(); } catch { }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
process.on('uncaughtException', (e) => { console.error('uncaught:', e); });

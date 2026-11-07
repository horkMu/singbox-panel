// lib/traffic.mjs — 直连 / 代理 双通道流量统计（面板侧，不改内核配置）
//
// 背景：clash API 的 /traffic 只有一个全局速率 {up,down}（直连+代理混在一起）。
// 要分类只能读 /connections：
//   每条连接带 chains —— ["bypass"] = 直连；["<节点>", "proxy"] = 走代理；其它为 other；
//   并带该连接的累计 upload/download。对同一 id 取相邻两次采样的差值 = 该秒增量。
//   新出现的连接（首个采样）直接计入其全部累计值 —— 它在之前从未被统计过，不是重复计算；
//   只有进程启动后的第一次采样整体只做基线（否则会把面板重启前的历史累计当成一秒流量）。
// 今日累计按日切、15s 节流落盘，面板重启不清零。

import http from 'node:http';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const HIST_MAX = 60;      // 60s 环形缓冲
const FLUSH_MS = 15000;   // 今日累计落盘节流
const TOP_N = 8;          // 明细每类条数
const SAMPLE_MS = 300;    // 采样间隔：短连接在两次采样之间生灭会漏计，300ms 把漏采窗口压到 1/3
const HIST_STEP_MS = 950; // 折线点聚合间隔（约 1s 一个点）

const zero = () => ({ up: 0, dn: 0 });
const dateStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function clashGet(port, path, timeout = 2500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', timeout }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return finish(null); }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        if (buf.length > 16 * 1024 * 1024) { req.destroy(); finish(null); }
      });
      res.on('end', () => { try { finish(JSON.parse(buf)); } catch { finish(null); } });
      res.on('error', () => finish(null));
    });
    req.on('timeout', () => { req.destroy(); finish(null); });
    req.on('error', () => finish(null));
    req.end();
  });
}

function classify(chains) {
  const a = Array.isArray(chains) ? chains : [];
  if (a.includes('bypass') || a.includes('direct')) return 'direct';
  if (a.includes('proxy')) return 'proxy';
  return 'other';
}

function procName(p) {
  if (!p) return '';
  return String(p).split(/[\\/]/).pop().replace(/\.exe$/i, '');
}

export class TrafficSplitter {
  constructor({ getPort, dataFile }) {
    this.getPort = typeof getPort === 'function' ? getPort : () => getPort;
    this.dataFile = dataFile;
    this.timer = null;
    this.busy = false;
    this.warm = false;                  // 第一次采样只建基线
    this.prev = new Map();              // id -> {up, dn, cls}
    this.rate = { direct: zero(), proxy: zero(), other: zero() };
    this.conns = { direct: 0, proxy: 0, other: 0 };
    this.top = { direct: [], proxy: [] };
    this.hist = [];
    this.histAcc = { direct: zero(), proxy: zero() };  // 采样窗口内累计，约每 1s 聚合成一个 hist 点
    this.histT = 0;
    this.t0 = 0;                        // 上次采样时刻，用于把增量归一成 B/s
    this.subs = new Set();
    this.today = { date: dateStr(), direct: zero(), proxy: zero() };
    this.dirty = false;
    this.lastFlush = 0;
    this.err = '';
    this.load();
  }

  // ---------- 今日累计持久化 ----------
  load() {
    try {
      const d = JSON.parse(readFileSync(this.dataFile, 'utf8'));
      if (d && d.date === dateStr()) {
        this.today = {
          date: d.date,
          direct: { up: Number(d.direct?.up) || 0, dn: Number(d.direct?.dn) || 0 },
          proxy: { up: Number(d.proxy?.up) || 0, dn: Number(d.proxy?.dn) || 0 },
        };
      }
    } catch { }
  }

  flush(force = false) {
    const now = Date.now();
    if (!force) {
      if (!this.dirty || now - this.lastFlush < FLUSH_MS) return;
    }
    try {
      mkdirSync(dirname(this.dataFile), { recursive: true });
      writeFileSync(this.dataFile, JSON.stringify(this.today, null, 2), 'utf8');
      this.dirty = false;
      this.lastFlush = now;
    } catch { }
  }

  // ---------- 采样 ----------
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = Date.now();
      const dt = this.t0 ? Math.max(0.05, (now - this.t0) / 1000) : 1;
      this.t0 = now;
      const data = await clashGet(this.getPort(), '/connections');
      const next = new Map();
      const delta = { direct: zero(), proxy: zero(), other: zero() };   // 本采样窗口的真实字节增量
      const conns = { direct: 0, proxy: 0, other: 0 };
      const rows = [];

      if (data && Array.isArray(data.connections)) {
        this.err = '';
        if (this.today.date !== dateStr()) {
          this.today = { date: dateStr(), direct: zero(), proxy: zero() };
          this.dirty = true;
        }
        for (const c of data.connections) {
          const id = c.id;
          if (!id) continue;
          const cls = classify(c.chains);
          const up = Number(c.upload) || 0;
          const dn = Number(c.download) || 0;
          const last = this.prev.get(id);
          let dUp = 0, dDn = 0;   // 本秒速率增量（只统计相邻采样差分，避免假尖峰）
          let tUp = 0, tDn = 0;   // 今日累计增量（新连接首采样全额计入，之前从未统计过）
          if (!last) {
            // 启动后第一次采样只做基线，不计入任何累计
            if (this.warm) { tUp = up; tDn = dn; }
          } else {
            dUp = Math.max(0, up - last.up);
            dDn = Math.max(0, dn - last.dn);
            tUp = dUp; tDn = dDn;
          }
          next.set(id, { up, dn, cls });
          delta[cls].up += dUp; delta[cls].dn += dDn;
          conns[cls]++;
          if (dUp || dDn) {
            const m = c.metadata || {};
            rows.push({
              cls,
              bytes: dUp + dDn,
              host: String(m.host || m.destinationIP || '').slice(0, 64),
              proc: procName(m.processPath).slice(0, 32),
              up: dUp, dn: dDn,
            });
          }
          if (cls !== 'other' && this.today[cls]) { this.today[cls].up += tUp; this.today[cls].dn += tDn; }
        }
        this.warm = true;
        this.prev = next;
      } else {
        // 内核没起来 / API 不可达：速率归零，别让旧值挂着
        this.err = 'clash API 不可达（内核未运行？）';
        this.prev = new Map();
        this.warm = false;
      }

      const rate = { direct: zero(), proxy: zero(), other: zero() };// 归一成 B/s（采样间隔 300ms）
      for (const k of ['direct', 'proxy', 'other']) {
        rate[k].up = Math.round(delta[k].up / dt);
        rate[k].dn = Math.round(delta[k].dn / dt);
      }
      this.rate = rate;
      this.conns = conns;
      rows.sort((a, b) => b.bytes - a.bytes);
      this.top = {
        direct: rows.filter(r => r.cls === 'direct').slice(0, TOP_N),
        proxy: rows.filter(r => r.cls === 'proxy').slice(0, TOP_N),
      };
      if (delta.direct.up + delta.direct.dn + delta.proxy.up + delta.proxy.dn > 0) this.dirty = true;

      // hist：约每 1s 聚合一个点（采样 300ms，5 个窗口一个点）
      this.histAcc.direct.up += delta.direct.up; this.histAcc.direct.dn += delta.direct.dn;
      this.histAcc.proxy.up += delta.proxy.up; this.histAcc.proxy.dn += delta.proxy.dn;
      if (!this.histT || now - this.histT >= HIST_STEP_MS) {
        this.hist.push({ t: now, du: this.histAcc.direct.up, dd: this.histAcc.direct.dn, pu: this.histAcc.proxy.up, pd: this.histAcc.proxy.dn });
        if (this.hist.length > HIST_MAX) this.hist.splice(0, this.hist.length - HIST_MAX);
        this.histAcc = { direct: zero(), proxy: zero() };
        this.histT = now;
      }

      this.flush();
      const snap = this.snapshot();
      for (const fn of this.subs) { try { fn(snap); } catch { } }
    } finally {
      this.busy = false;
    }
  }

  // ---------- 对外快照 ----------
  snapshot() {
    const r = this.rate;
    return {
      ts: Date.now(),
      total: { up: r.direct.up + r.proxy.up + r.other.up, dn: r.direct.dn + r.proxy.dn + r.other.dn },
      direct: r.direct,
      proxy: r.proxy,
      other: r.other,
      today: { date: this.today.date, direct: this.today.direct, proxy: this.today.proxy },
      conns: this.conns,
      top: this.top,
      hist: this.hist,
      err: this.err,
    };
  }

  subscribe(fn) {
    this.subs.add(fn);
    return () => { this.subs.delete(fn); };
  }

  start() {
    if (this.timer) return;
    this.tick().catch(() => { });
    this.timer = setInterval(() => { this.tick().catch(() => { }); }, SAMPLE_MS);
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.flush(true);
  }
}

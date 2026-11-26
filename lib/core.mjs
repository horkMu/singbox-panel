// lib/core.mjs — sing-box 内核进程管理 + Clash API 客户端
//
// 进程生命周期加固（2026-10-31）：
//  1) start/stop 内部串行化：面板有 8+ 个入口会调 applyConfig()，并发 start 会
//     产生多个内核进程，抢 cache.db 的 bbolt 排他锁 -> "pre-start cache file: timeout"
//     -> 退出 -> 自动重启 -> 再抢锁，形成死循环。
//  2) 自动重启定时器可取消：stop() 之后排定的重启必须失效（原先会把手动停止又拉起来）。
//  3) 启动前清理脱离管理的孤儿内核（占端口 / 占 cache.db 锁的那个）。
//  4) running 用真实存活性判断（process.kill(pid,0)），不再依赖 killed 标志。
//  5) 连续失败熔断，避免 30s 一轮无限重试。
import { spawn, exec } from 'node:child_process';
import { existsSync, mkdirSync, appendFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const LOG_RING = 800;

/** Windows 上 process.kill 对 powershell 子进程树不可靠，统一用 taskkill /F /T 兜底 */
function guardedKill(pid) {
  if (!pid) return;
  try { process.kill(pid); } catch { }
  try {
    exec(`taskkill /F /T /PID ${pid}`, { windowsHide: true }, () => { });
  } catch { }
}

export class CoreManager {
  constructor({ binPath, logDir = 'logs', clashPort = 9090, cachePath = null }) {
    this.binPath = resolve(binPath);
    this.logDir = resolve(logDir);
    this.clashPort = clashPort;
    this.cachePath = cachePath ? resolve(cachePath) : null;
    this.proc = null;
    this.ring = [];
    this.startedAt = null;
    this.configPath = null;
    this.lastConfig = null;
    this.lastExit = null;
    this.restarts = 0;
    this.maxRestarts = 8;      // 连续失败熔断阈值
    this.autoRestart = true;
    this._wantRun = false;
    this._restartTimer = null; // 待执行的自动重启
    this._stableTimer = null;  // 稳定运行计时（到点清零 restarts）
    this._queue = Promise.resolve(); // start/stop 串行队列
    if (!existsSync(this.logDir)) mkdirSync(this.logDir, { recursive: true });
  }

  /** 串行化：所有 start/stop 走同一条队列，杜绝并发 spawn */
  _serial(fn) {
    const run = this._queue.then(fn, fn);
    this._queue = run.then(() => {}, () => {});
    return run;
  }

  get running() {
    if (!this.proc || this.proc.exitCode !== null) return false;
    try { process.kill(this.proc.pid, 0); return true; } catch { return false; }
  }

  push(kind, text) {
    const lines = String(text).split(/\r?\n/).filter((l) => l.length);
    for (const l of lines) {
      this.ring.push({ t: Date.now(), kind, line: l });
      if (this.ring.length > LOG_RING) this.ring.shift();
    }
    if (lines.length) {
      const f = join(this.logDir, `sing-box-${new Date().toISOString().slice(0, 10)}.log`);
      try {
        appendFileSync(f, lines.map((l) => `[${new Date().toISOString()}] [${kind}] ${l}`).join('\n') + '\n', 'utf8');
      } catch { }
    }
  }

  logs(limit = 200) { return this.ring.slice(-limit); }

  // ---------- 进程工具 ----------
  /**
   * 跑一条 PowerShell 语句。
   * 必须带硬超时：2026-11-27 的一次自愈在「停止内核」后卡了 653s 没有任何日志，
   * 而 exec 无 timeout 时会永远等下去（网络栈重配置期间 Get-NetRoute/netsh 会长时间不返回）。
   * 超时后先 kill 再 taskkill /T 兜底，避免留下孤儿子进程。
   */
  _ps(cmd, timeoutMs = 20000) {
    return new Promise((res) => {
      let settled = false;
      let guard = null;
      const done = (v) => {
        if (settled) return;
        settled = true;
        if (guard) clearTimeout(guard);
        res(v);
      };
      const cp = exec(`powershell -NoProfile -NonInteractive -Command "${cmd}"`, { windowsHide: true },
        (err, out) => {
          const timedOut = !!(err && (err.killed || err.signal));
          if (timedOut) this.push('warn', `[超时] powershell 命令 ${timeoutMs}ms 未返回: ${String(cmd).slice(0, 80)}`);
          done({ ok: !err, out: String(out || '').trim(), timedOut });
        });
      guard = setTimeout(() => {
        guardedKill(cp?.pid);
        done({ ok: false, out: '', timedOut: true });
      }, timeoutMs);
    });
  }

  /** 单个串行步骤计时：超过 1s 才写日志，正常路径不产生噪音 */
  async _timed(label, fn) {
    const t0 = Date.now();
    try { return await fn(); }
    finally {
      const ms = Date.now() - t0;
      if (ms >= 1000) this.push('info', `[stage] ${label} ${(ms / 1000).toFixed(1)}s`);
    }
  }

  /** 本项目 sing-box 进程清单：[{pid, cmd}] */
  async _listKernels() {
    const r = await this._ps(
      `Get-CimInstance Win32_Process -Filter \\"Name='sing-box.exe'\\" | ForEach-Object { $_.ProcessId.ToString() + '|' + $_.CommandLine }`);
    return r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((s) => {
      const i = s.indexOf('|');
      return { pid: Number(s.slice(0, i)), cmd: s.slice(i + 1) };
    }).filter((p) => Number.isFinite(p.pid));
  }

  /** 强杀一个 PID（Windows 上 SIGKILL 不可靠，用 taskkill /F /T 兜底） */
  async _hardKill(pid) {
    if (!pid) return false;
    try { process.kill(pid); } catch { }
    await new Promise((r) => setTimeout(r, 300));
    try { process.kill(pid, 0); } catch { return true; } // 已经没了
    await new Promise((res) => {
      exec(`taskkill /F /T /PID ${pid}`, { windowsHide: true, timeout: 10000 }, () => res());
    });
    for (let i = 0; i < 20; i++) {
      try { process.kill(pid, 0); } catch { return true; }
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  /**
   * 清理脱离管理的孤儿内核。
   * 上一代面板/并发 start 留下的 sing-box 会占住 3080/9090 和 cache.db 的排他锁，
   * 新内核启动即 FATAL "pre-start cache file: timeout"。
   */
  async killStrays(keepPid = null) {
    return this._timed('killStrays', async () => {
      const list = await this._listKernels();
      const mine = list.filter((p) => p.cmd.includes('singbox-panel') || p.cmd.includes(this.binPath));
      const strays = mine.filter((p) => p.pid !== keepPid);
      if (!strays.length) return 0;
      this.push('warn', `发现 ${strays.length} 个失控内核进程（PID ${strays.map((s) => s.pid).join(',')}），正在清理 ...`);
      for (const s of strays) await this._hardKill(s.pid);
      await new Promise((r) => setTimeout(r, 600));
      return strays.length;
    });
  }

  /** cache.db 是否被本进程以外的进程占用（bbolt 排他锁） */
  async cacheLockBusy() {
    if (!this.cachePath || !existsSync(this.cachePath)) return false;
    const r = await this._ps(
      `try { $fs=[System.IO.File]::Open('${this.cachePath.replace(/'/g, "''")}','Open','ReadWrite','None'); $fs.Close(); 'FREE' } catch { 'BUSY' }`);
    return r.out.includes('BUSY');
  }

  /**
   * 清理残留 TUN 设备 + 残留路由。
   * 内核被强杀（TerminateProcess / 面板被任务管理器结束 / 崩溃）时 wintun 适配器
   * 不会释放，下次启动直接 FATAL：
   *   configure tun interface: Cannot create a file when that file already exists
   * 单纯 Disable-NetAdapter 不够（网卡还在系统里），必须把 PnP 设备移除；
   * 设备移除后它挂着的 auto_route 路由才会真正消失，但强杀有时会留下孤儿路由，
   * 所以再兜底扫一遍 InterfaceAlias 类似 tun* 的路由。
   */
  async cleanupTun(ifName = 'tun0') {
    const devs = await this._ps(
      `Get-PnpDevice -Class Net -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -like '*sing-tun*' -or $_.FriendlyName -like 'sing-box*' -or $_.FriendlyName -like '*wintun*' } | Select-Object -ExpandProperty InstanceId`);
    const ids = (devs.out || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    let removed = 0;
    if (ids.length) {
      this.push('warn', `检测到残留 TUN 设备 ${ids.length} 个（上次内核被强杀留下），正在移除 ...`);
      for (const id of ids) {
        // 先尝试正常移除，再兜底强删
        for (const cmd of [`pnputil.exe /remove-device '${id}'`, `pnputil.exe /remove-device /force '${id}'`]) {
          const r = await this._ps(cmd);
          if (r.ok) { removed++; break; }
        }
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    // 孤儿路由：内核被强杀后指向 tun 的默认路由/明细路由可能还挂在表里
    const routes = await this._ps(
      `$n=0; Get-NetRoute -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceAlias -like 'tun*' } | ForEach-Object { Remove-NetRoute -InputObject $_ -Confirm:$false -ErrorAction SilentlyContinue; $n++ }; $n`);
    const rn = Number(routes.out) || 0;
    if (rn > 0) this.push('warn', `清理残留 TUN 路由 ${rn} 条`);
    return removed > 0 || rn > 0;
  }

  /** 校验配置：sing-box check -c file（带硬超时，绝不无限等） */
  check(configPath, timeoutMs = 15000) {
    return new Promise((res) => {
      const p = spawn(this.binPath, ['check', '-c', configPath], { windowsHide: true });
      let out = '';
      let settled = false;
      const finish = (v) => { if (settled) return; settled = true; clearTimeout(t); res(v); };
      const t = setTimeout(() => {
        guardedKill(p.pid);
        this.push('warn', `[超时] sing-box check ${timeoutMs}ms 未返回（已强制结束）`);
        finish({ ok: false, code: -2, output: `check timeout ${timeoutMs}ms`, timedOut: true });
      }, timeoutMs);
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => finish({ ok: code === 0, code, output: out.trim() }));
      p.on('error', (e) => finish({ ok: false, code: -1, output: String(e) }));
    });
  }

  // ---------- 启停 ----------
  start(configPath, configObj) {
    // 合并连续的重启请求：排队期间又来新请求时，旧的直接跳过，只执行最后一次
    this._gen = (this._gen || 0) + 1;
    const gen = this._gen;
    return this._serial(async () => {
      if (gen !== this._gen) return { skipped: true, pid: this.proc?.pid ?? null };
      return this._start(configPath, configObj);
    });
  }

  stop() {
    this._gen = (this._gen || 0) + 1; // 让排队中的启动请求失效
    return this._serial(() => this._stop());
  }

  async _start(configPath, configObj) {
    // 先停掉受管进程（含即将触发的自动重启）
    this._clearRestartTimer();
    if (this.proc) await this._timed('_start:stop-old', () => this._stop());
    // 再清掉一切不受管的同类进程：它们持有 cache.db 排他锁和监听端口
    await this._timed('_start:killStrays', () => this.killStrays(null));
    const busy = await this._timed('_start:cacheLockBusy', () => this.cacheLockBusy());
    if (busy) {
      this.push('warn', 'cache.db 仍被外部进程占用，继续尝试启动（可能再次 timeout）');
    }

    this.configPath = resolve(configPath);
    mkdirSync(dirname(this.configPath), { recursive: true });
    this.lastConfig = configObj;
    await this._timed('_start:writeConfig', async () =>
      writeFileSync(this.configPath, JSON.stringify(configObj, null, 2), 'utf8'));

    const hasTun = (configObj.inbounds || []).some((i) => i.type === 'tun');
    if (hasTun) await this._timed('_start:cleanupTun', () => this.cleanupTun('tun0'));

    const chk = await this._timed('_start:check', () => this.check(this.configPath));
    if (!chk.ok) {
      this.push('error', `配置校验失败: ${chk.output}`);
      throw new Error(`配置校验失败: ${chk.output}`);
    }

    this.push('info', `=== 启动内核 === ${this.configPath}`);
    const p = spawn(this.binPath, ['run', '-c', this.configPath], {
      cwd: dirname(this.binPath),
      windowsHide: true,
    });
    this.proc = p;
    this.startedAt = Date.now();
    this._wantRun = true;

    p.stdout.on('data', (d) => this.push('out', d.toString()));
    p.stderr.on('data', (d) => this.push('err', d.toString()));
    p.on('error', (e) => {
      this.push('error', `内核进程错误: ${e.message}`);
      if (this.proc === p) this.proc = null;
    });
    p.on('exit', (code, sig) => {
      if (this.proc !== p) return; // 已经被新进程取代，忽略旧事件
      this.lastExit = { code, sig, at: Date.now() };
      this.push('info', `=== 内核退出 code=${code} ===`);
      if (this._stableTimer) { clearTimeout(this._stableTimer); this._stableTimer = null; }
      if (!this._wantRun || !this.autoRestart || !this.lastConfig) return;
      this.restarts++;
      if (this.restarts > this.maxRestarts) {
        this._wantRun = false;
        this.push('error', `内核连续失败 ${this.restarts - 1} 次，已停止自动重启（请检查 cache.db 锁 / 端口占用后手动启动）`);
        return;
      }
      const delay = Math.min(30000, 3000 * this.restarts);
      this.push('warn', `${delay}ms 后自动重启内核（第 ${this.restarts} 次）`);
      this._clearRestartTimer();
      this._restartTimer = setTimeout(() => {
        this._restartTimer = null;
        if (!this._wantRun) return; // 期间被手动停止
        this.start(this.configPath, this.lastConfig)
          .catch((e) => this.push('error', `自动重启失败: ${e.message}`));
      }, delay);
    });

    // 稳定运行 60s 后清零计数，正常使用中的偶发重启不会累积到熔断
    if (this._stableTimer) clearTimeout(this._stableTimer);
    this._stableTimer = setTimeout(() => { this.restarts = 0; }, 60000);
    if (this._stableTimer.unref) this._stableTimer.unref();

    return { pid: p.pid };
  }

  _clearRestartTimer() {
    if (this._restartTimer) { clearTimeout(this._restartTimer); this._restartTimer = null; }
  }

  async _stop() {
    this._wantRun = false;
    this._clearRestartTimer();
    if (!this.proc) {
      // 没有受管进程，也可能还有孤儿占着端口
      await this.killStrays(null);
      return;
    }
    const p = this.proc;
    const pid = p.pid;
    this.push('info', '=== 停止内核 ===');
    this.proc = null; // 先摘引用，避免 exit 回调排自动重启
    const dead = await this._timed('_stop:hardKill', () => this._hardKill(pid));
    if (!dead) this.push('warn', `内核 PID ${pid} 未能终止（可能需要管理员权限）`);
    try { p.removeAllListeners('exit'); } catch { }
    await this._timed('_stop:killStrays', () => this.killStrays(null));
    const hadTun = (this.lastConfig?.inbounds || []).some((i) => i.type === 'tun');
    // TUN 模式停止后等网卡释放，避免下一次启动撞 already exists
    await new Promise((r) => setTimeout(r, 900));
    // 若刚才走的是强杀/异常退出路径，wintun 设备与路由可能残留，这里兜底清掉
    if (hadTun) await this._timed('_stop:cleanupTun', () => this.cleanupTun('tun0'));
  }

  status() {
    return {
      running: this.running,
      pid: this.proc?.pid ?? null,
      startedAt: this.startedAt,
      uptimeSec: this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0,
      restarts: this.restarts,
      lastExit: this.lastExit,
      configPath: this.configPath,
    };
  }

  // ---------- Clash API ----------
  async clash(path, init = {}, timeoutMs = 6000) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(`http://127.0.0.1:${this.clashPort}${path}`, { ...init, signal: ac.signal });
      const text = await r.text();
      let body = text;
      try { body = JSON.parse(text); } catch { }
      return { ok: r.ok, status: r.status, body };
    } catch (e) {
      return { ok: false, status: 0, body: String(e?.message || e) };
    } finally { clearTimeout(t); }
  }

  async proxies() {
    const r = await this.clash('/proxies');
    if (!r.ok) return null;
    return r.body?.proxies || null;
  }

  async select(group, name) {
    return this.clash(`/proxies/${encodeURIComponent(group)}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  }

  async delay(tag, url = 'https://www.gstatic.com/generate_204', timeout = 5000) {
    const r = await this.clash(
      `/proxies/${encodeURIComponent(tag)}/delay?url=${encodeURIComponent(url)}&timeout=${timeout}`,
      {}, timeout + 2000);
    return r.ok ? r.body?.delay ?? null : null;
  }
}

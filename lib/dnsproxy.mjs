// lib/dnsproxy.mjs — 管理 dnsproxy 双实例（境外 DoH + 国内 DoH）
//
// 为什么不把 DNS 完全交给 sing-box：
//   sing-box 1.9.7 的 dns server 用 detour:proxy 时，境外域名解析会失败
//   （实测 172.19.0.2 上 baidu/taobao 正常、google/github/youtube 全空），
//   所以还需要本地 dnsproxy 兜住系统 DNS。
//
// 为什么放进面板管理而不是继续用计划任务：
//   两个 dnsproxy + 内核 + 端口自检本来要 4 个计划任务，现在统一由面板拉起，
//   生命周期一致（面板停 = 全部停），不会再出现"面板没起但 DNS 任务在跑"的错配。
import { spawn, exec } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export class DnsProxyManager {
  constructor({ binPath, logDir = 'logs' }) {
    this.binPath = resolve(binPath);
    this.logDir = resolve(logDir);
    this.procs = [];
    this.ring = [];
    if (!existsSync(this.logDir)) mkdirSync(this.logDir, { recursive: true });
  }

  get running() { return this.procs.some((p) => p.proc && p.proc.exitCode === null); }

  push(kind, text) {
    for (const line of String(text).split(/\r?\n/).filter(Boolean)) {
      this.ring.push({ t: Date.now(), kind, line });
      if (this.ring.length > 400) this.ring.shift();
    }
  }

  /** 配置：境外 + 国内 两套；国内那条给 NRPT 规则的域名用 */
  static INSTANCES = [
    {
      name: 'dns-remote', listen: '127.0.0.1',
      args: ['-l', '127.0.0.1', '-p', '53',
        '-u', 'https://1.1.1.1/dns-query',
        '--fallback', '127.0.0.2:53',
        '--cache', '--cache-size', '4194304', '--ipv6-disabled'],
    },
    {
      name: 'dns-cn', listen: '127.0.0.2',
      args: ['-l', '127.0.0.2', '-p', '53',
        '-u', 'https://dns.alidns.com/dns-query',
        '--bootstrap', '223.5.5.5',
        '--cache', '--cache-size', '4194304', '--ipv6-disabled'],
    },
  ];

  async start() {
    if (!existsSync(this.binPath)) {
      this.push('warn', `未找到 ${this.binPath}，跳过 dnsproxy`);
      return { ok: false, reason: 'bin-missing' };
    }
    // 清理孤儿 dnsproxy（面板被强杀时子进程会残留，占着 53 端口）
    await this.killStray();
    await this.stop();
    const started = [];
    for (const inst of DnsProxyManager.INSTANCES) {
      // 53 端口可能被别的组件占着（旧计划任务的残留），先探测
      const busy = await this.portBusy(inst.listen);
      if (busy) {
        this.push('warn', `${inst.name}: ${inst.args[2]}:53 已被占用，跳过（可能是旧任务残留）`);
        continue;
      }
      const p = spawn(this.binPath, inst.args, { cwd: resolve('.'), windowsHide: true });
      p.stdout.on('data', (d) => this.push('out', `[${inst.name}] ${d}`));
      p.stderr.on('data', (d) => this.push('out', `[${inst.name}] ${d}`));
      p.on('exit', (c) => this.push('info', `[${inst.name}] 退出 code=${c}`));
      this.procs.push({ name: inst.name, proc: p });
      started.push(inst.name);
    }
    await new Promise((r) => setTimeout(r, 1200));
    this.push('info', `dnsproxy 已启动: ${started.join(', ') || '无'}`);
    return { ok: started.length > 0, started };
  }

  /** 只杀本项目 bin 目录下的 dnsproxy，不碰别的 */
  killStray() {
    const exe = this.binPath.replace(/\\/g, '\\\\');
    return new Promise((res) => {
      exec(`powershell -NoProfile -NonInteractive -Command "Get-Process dnsproxy -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${exe}' } | Stop-Process -Force -ErrorAction SilentlyContinue"`,
        { windowsHide: true }, () => {
          this.push('info', '已清理孤儿 dnsproxy 进程');
          setTimeout(res, 800);
        });
    });
  }

  portBusy(host) {
    return new Promise((res) => {
      exec(`powershell -NoProfile -NonInteractive -Command "(Get-NetTCPConnection -LocalAddress ${host} -LocalPort 53 -State Listen -ErrorAction SilentlyContinue | Measure-Object).Count"`,
        { windowsHide: true }, (err, out) => {
          if (err) return res(false);
          res(Number(String(out).trim()) > 0);
        });
    });
  }

  async stop() {
    const alive = this.procs.filter((x) => x.proc && x.proc.exitCode === null);
    if (!alive.length) { this.procs = []; return; }
    for (const { name, proc } of alive) {
      this.push('info', `停止 ${name}`);
      try { proc.kill(); } catch { }
    }
    await new Promise((r) => setTimeout(r, 800));
    for (const { proc } of alive) { try { proc.kill('SIGKILL'); } catch { } }
    this.procs = [];
  }

  status() {
    return {
      running: this.running,
      instances: this.procs.map((x) => ({
        name: x.name,
        pid: x.proc?.pid ?? null,
        alive: !!(x.proc && x.proc.exitCode === null),
      })),
    };
  }

  logs(limit = 80) { return this.ring.slice(-limit); }
}

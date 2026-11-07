// lib/sysproxy.mjs — Windows 系统代理托管（WinINET + WinHTTP），可回滚
//
// 解决两个问题：
//   1) 面板切到「系统代理」模式时，原来只是起了 127.0.0.1:3080，从没写过注册表 ——
//      浏览器/Electron 根本不知道有代理，必须手动去 Windows 设置里填，切回来又会残留。
//   2) 只写 WinINET 覆盖不到 WinHTTP 客户端（系统更新、部分服务、部分 CLI），
//      这里顺带用 netsh winhttp 同步，失败只告警（需要管理员）。
//
// 安全约束：
//   * 首次接管前把原始 ProxyEnable/ProxyServer/ProxyOverride/AutoConfigURL 快照到
//     data/sysproxy-backup.json，停止时按快照逐字段还原（不再无脑置 0）。
//   * 只在「当前值是面板写的 127.0.0.1:<port>」或「从未接管」时才回滚，
//     避免把用户后来手动改的代理设置误伤。
//   * 写注册表后调用 wininet InternetSetOption 刷新，Chrome/Edge 立即生效，
//     不用重启浏览器或注销。
import { exec as nodeExec } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';

const REG = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

// 刷新 WinINET：INTERNET_OPTION_SETTINGS_CHANGED(39) + INTERNET_OPTION_REFRESH(37)
const REFRESH =
  `$sig='[DllImport("wininet.dll", SetLastError=true, CharSet=CharSet.Auto)] public static extern bool InternetSetOption(IntPtr h, int opt, IntPtr buf, int len);';` +
  `$t=Add-Type -MemberDefinition $sig -Name 'WinInetApi' -Namespace 'SysProxy' -PassThru;` +
  `[void]$t::InternetSetOption([IntPtr]::Zero,39,[IntPtr]::Zero,0);` +
  `[void]$t::InternetSetOption([IntPtr]::Zero,37,[IntPtr]::Zero,0);`;

// 内网/保留段直连，别把局域网、Docker、Tailscale、WSL 的访问也塞进代理
const BYPASS = [
  '<local>', 'localhost', '127.*', '10.*', '169.254.*', '100.64.*',
  '172.16.*', '172.17.*', '172.18.*', '172.19.*', '172.20.*', '172.21.*', '172.22.*', '172.23.*',
  '172.24.*', '172.25.*', '172.26.*', '172.27.*', '172.28.*', '172.29.*', '172.30.*', '172.31.*',
  '192.168.*', '*.local', '*.lan', '*.home.arpa', '*.ts.net', '*.internal',
].join(';');

export class SysProxyManager {
  constructor({ backupPath, push = () => { } }) {
    this.backupPath = backupPath;
    this.push = push;
    this.server = null; // 面板当前写的 server，如 127.0.0.1:3080
  }

  _ps(cmd) {
    return new Promise((res) => {
      nodeExec(`powershell -NoProfile -NonInteractive -Command "${cmd}"`, { windowsHide: true, timeout: 20000 },
        (err, out, serr) => res({ ok: !err, out: String(out || '').trim(), err: String(serr || '').trim() }));
    });
  }

  /** 读当前 WinINET 设置 */
  async read() {
    const r = await this._ps(
      `$p=Get-ItemProperty -Path '${REG}' -ErrorAction SilentlyContinue;` +
      `[pscustomobject]@{enable=[int]$p.ProxyEnable;server=[string]$p.ProxyServer;override=[string]$p.ProxyOverride;autoconfig=[string]$p.AutoConfigURL}|ConvertTo-Json -Compress`);
    try { return JSON.parse(r.out); } catch { return null; }
  }

  /** 读当前 WinHTTP 设置（解析成结构，原文可能因 OEM 代码页乱码，故只取 ASCII 字段） */
  async readWinHttp() {
    const r = await this._ps('chcp 65001 | Out-Null; netsh winhttp show proxy');
    const txt = r.out || '';
    const m = txt.match(/(?:Proxy Server\(s\)|代理服务器)\s*:\s*([^\r\n]+)/i);
    return { direct: !m, proxy: m ? m[1].trim() : '' };
  }

  backup() {
    if (!existsSync(this.backupPath)) return null;
    try { return JSON.parse(readFileSync(this.backupPath, 'utf8')); } catch { return null; }
  }

  /** 接管系统代理：WinINET 立即生效，WinHTTP 尽力同步 */
  async enable(port) {
    const server = `127.0.0.1:${port}`;
    const cur = await this.read();
    if (!cur) return { ok: false, error: '读取注册表失败' };
    if (cur.enable === 1 && cur.server === server) {
      this.server = server;
      return { ok: true, unchanged: true, server };
    }
    // 只在第一次接管前快照：之后每次都覆盖会把面板自己的值当成"原值"
    if (!existsSync(this.backupPath)) {
      let winhttp = null;
      try { winhttp = await this.readWinHttp(); } catch { }
      writeFileSync(this.backupPath,
        JSON.stringify({ ...cur, winhttp, takenAt: new Date().toISOString() }, null, 2), 'utf8');
      this.push('info', `系统代理已快照原设置（原 ProxyEnable=${cur.enable}）`);
    }
    const r = await this._ps(
      `Set-ItemProperty -Path '${REG}' -Name ProxyEnable -Value 1 -Type DWord;` +
      `Set-ItemProperty -Path '${REG}' -Name ProxyServer -Value '${server}' -Type String;` +
      `Set-ItemProperty -Path '${REG}' -Name ProxyOverride -Value '${BYPASS}' -Type String;` +
      REFRESH +
      `;'OK'`);
    if (!r.ok || !r.out.includes('OK')) return { ok: false, error: r.err || '写入注册表失败' };
    this.server = server;

    // WinHTTP：让系统更新/服务类客户端也走代理；非管理员会失败，只告警
    const w = await this._ps('netsh winhttp import proxy source=ie');
    if (!w.ok) this.push('warn', 'WinHTTP 代理同步失败（需要管理员，仅影响系统服务类客户端）');
    this.push('info', `系统代理已指向 ${server}（WinINET 已刷新，浏览器无需重启）`);
    return { ok: true, server };
  }

  /** 恢复接管前的设置 */
  async disable() {
    const cur = await this.read();
    const bk = this.backup();
    const mine = !!cur && /^127\.0\.0\.1:\d+$/.test(cur.server || '');
    // 既不是面板写的、也没有备份：不动它
    if (!mine && !bk) return { ok: true, skipped: true, reason: '未接管过系统代理' };

    const enable = bk ? Number(bk.enable) || 0 : 0;
    const server = bk ? String(bk.server || '') : '';
    const override = bk ? String(bk.override || '') : '';
    const autoconfig = bk ? String(bk.autoconfig || '') : '';

    let cmd =
      `Set-ItemProperty -Path '${REG}' -Name ProxyEnable -Value ${enable} -Type DWord;` +
      `Set-ItemProperty -Path '${REG}' -Name ProxyServer -Value '${server.replace(/'/g, "''")}' -Type String;`;
    cmd += override
      ? `Set-ItemProperty -Path '${REG}' -Name ProxyOverride -Value '${override.replace(/'/g, "''")}' -Type String;`
      : `Remove-ItemProperty -Path '${REG}' -Name ProxyOverride -ErrorAction SilentlyContinue;`;
    cmd += autoconfig
      ? `Set-ItemProperty -Path '${REG}' -Name AutoConfigURL -Value '${autoconfig.replace(/'/g, "''")}' -Type String;`
      : `Remove-ItemProperty -Path '${REG}' -Name AutoConfigURL -ErrorAction SilentlyContinue;`;
    cmd += REFRESH + `;'OK'`;
    const r = await this._ps(cmd);
    if (!r.ok) return { ok: false, error: r.err || '还原注册表失败' };

    // WinHTTP 还原
    try {
      const w = bk?.winhttp;
      const proxy = typeof w === 'string' ? '' : (w?.proxy || '');
      const direct = typeof w === 'string' ? !w : (w ? w.direct : true);
      if (!direct && proxy) {
        const val = proxy.split(/\s+/)[0];
        await this._ps(`netsh winhttp set proxy proxy-server="${val}"`);
      } else {
        await this._ps('netsh winhttp reset proxy');
      }
    } catch { }

    try { unlinkSync(this.backupPath); } catch { }
    this.server = null;
    this.push('info', `系统代理已还原（ProxyEnable=${enable}${server ? `, ${server}` : ''}）`);
    return { ok: true, restored: { enable, server } };
  }

  /** 给 /api/status 用的摘要（不泄露无关内容） */
  async status() {
    const cur = await this.read();
    return {
      active: !!cur && cur.enable === 1,
      server: cur?.server || '',
      managed: !!this.server && cur?.server === this.server,
      backup: existsSync(this.backupPath),
    };
  }
}

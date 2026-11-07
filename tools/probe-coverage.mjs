// probe-coverage.mjs — 校验 /api/traffic-split 的分层合计是否漏采（对比内核全局 /traffic）
// 用法: node tools/probe-coverage.mjs [秒数]
// 方法：用「今日累计字节」的增量对比内核全局 /traffic 的累加值。
//   注意1：必须异步 spawn，execSync 会阻塞事件循环让两条采样流失真。
//   注意2：不要累加 SSE 帧里的 rate 字段（那是 B/s 速率，300ms 一帧，累加会放大 3.3 倍），
//          要累加字节量，所以走 today 累计的差值。
const SECS = Number(process.argv[2] || 16) * 1000;

const gl = { up: 0, dn: 0 };
let firstToday = null, lastToday = null, frames = 0;

async function stream(url, onJson) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), SECS);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    const dec = new TextDecoder();
    let buf = '';
    for await (const ch of r.body) {
      buf += dec.decode(ch, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const payload = line.startsWith('data:') ? line.slice(5) : line;
        try { onJson(JSON.parse(payload)); } catch {}
      }
    }
  } catch {}
  clearTimeout(timer);
}

const { spawn } = await import('node:child_process');
const run = (args) => new Promise((res) => {
  const p = spawn('curl.exe', args, { stdio: 'ignore' });
  p.on('error', () => res());
  p.on('close', () => res());
});

const sum = (t) => (t.direct.up + t.direct.dn + t.proxy.up + t.proxy.dn);

const p = Promise.all([
  stream('http://127.0.0.1:9090/traffic', (j) => { gl.up += j.up || 0; gl.dn += j.down || 0; }),
  stream('http://127.0.0.1:9091/api/traffic-split', (j) => {
    if (!j.today) return;
    frames++;
    if (firstToday === null) firstToday = j.today;
    lastToday = j.today;
  }),
]);

await new Promise((r) => setTimeout(r, 1500));
await Promise.all([
  run(['-s', '-o', 'NUL', '--max-time', '10', '-x', 'http://127.0.0.1:3080', 'https://speed.cloudflare.com/__down?bytes=3000000']),
  run(['-s', '-o', 'NUL', '--max-time', '10', '--noproxy', '*', 'http://mirrors.aliyun.com/ubuntu/ls-lR.gz']),
]);
await p;

const g = gl.up + gl.dn;
const s = firstToday && lastToday ? sum(lastToday) - sum(firstToday) : 0;
console.log('frames=%d  window=%ss', frames, (SECS / 1000).toFixed(0));
console.log('global bytes up=%d dn=%d total=%d', gl.up, gl.dn, g);
console.log('split  bytes total=%d', s);
console.log('coverage=%s%%', g ? (s / g * 100).toFixed(1) : 'n/a');

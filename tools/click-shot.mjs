// click-shot.mjs — 点击某个元素后分阶段截图，验证「任务条 + 按钮自锁」是否真的生效
// 用法: node click-shot.mjs <selector> <outPrefix> [waitMs1] [waitMs2]
const sel = process.argv[2] || '#btnPresetTick';
const prefix = process.argv[3] || 'logs/click';
const w1 = Number(process.argv[4] || 1500);
const w2 = Number(process.argv[5] || 20000);
const fs = await import('node:fs');

async function target() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch('http://127.0.0.1:9223/json/list')).json();
      const p = list.find((t) => t.type === 'page');
      if (p?.webSocketDebuggerUrl) return p.webSocketDebuggerUrl;
    } catch { }
    await new Promise((s) => setTimeout(s, 400));
  }
  throw new Error('CDP target unavailable');
}
const ws = new WebSocket(await target());
let id = 0; const pend = new Map();
ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
const send = (method, params = {}) => new Promise((res) => { const mid = ++id; pend.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });

async function shot(file) {
  const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  if (!r.result?.data) return console.log('shot failed', JSON.stringify(r.error || r));
  fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
  console.log('saved', file);
}
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: false });
  return r.result?.result?.value;
};

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: 'http://127.0.0.1:9091' });
await new Promise((s) => setTimeout(s, 6000));

const exists = await evalJs(`!!document.querySelector('${sel}')`);
console.log('target exists:', exists);
console.log('before: bar=', await evalJs(`document.querySelector('#taskbar').className`),
  ' btnDisabled=', await evalJs(`!!document.querySelector('${sel}').disabled`));
await evalJs(`document.querySelector('${sel}').click(); 1`);
await new Promise((s) => setTimeout(s, w1));
console.log('during: bar=', await evalJs(`document.querySelector('#taskbar').className`),
  ' label=', await evalJs(`document.querySelector('#taskLabel').textContent`),
  ' time=', await evalJs(`document.querySelector('#taskTime').textContent`),
  ' btnDisabled=', await evalJs(`!!document.querySelector('${sel}').disabled`),
  ' busyAttr=', await evalJs(`document.querySelector('${sel}').dataset.busy`));
// 再连点两次，验证自锁：不应产生第二次任务
await evalJs(`document.querySelector('${sel}').click(); document.querySelector('${sel}').click(); 1`);
console.log('after double-click recheck: label=', await evalJs(`document.querySelector('#taskLabel').textContent`));
await shot(prefix + '-busy.png');
await new Promise((s) => setTimeout(s, w2));
console.log('after: bar=', await evalJs(`document.querySelector('#taskbar').className`),
  ' btnDisabled=', await evalJs(`!!document.querySelector('${sel}').disabled`),
  ' toast=', await evalJs(`document.querySelector('#toast').textContent`));
await shot(prefix + '-done.png');
ws.close();

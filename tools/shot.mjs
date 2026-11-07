// shot.mjs — 用 CDP 给面板截图（验证 UI 是否真的渲染）
// 用法: node shot.mjs <url> <out.png> [width] [height]
const url = process.argv[2] || 'http://127.0.0.1:9091';
const out = process.argv[3] || 'shot.png';
const W = Number(process.argv[4] || 1440), H = Number(process.argv[5] || 1100);

async function cdp() {
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch('http://127.0.0.1:9223/json/list');
      const list = await r.json();
      const page = list.find((t) => t.type === 'page');
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { }
    await new Promise((s) => setTimeout(s, 500));
  }
  throw new Error('拿不到 CDP target');
}

const wsUrl = await cdp();
const ws = new WebSocket(wsUrl);
let id = 0;
const pend = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
});
await new Promise((r) => ws.addEventListener('open', r, { once: true }));

function send(method, params = {}) {
  const mid = ++id;
  return new Promise((res) => { pend.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
}

await send('Page.enable');
await send('Runtime.enable');
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url });
await new Promise((s) => setTimeout(s, 6000));   // 等前端拉完状态/节点/日志

// 可选：截图前先执行一段 JS（例如勾上某个复选框）
const jsExpr = process.argv[6];
if (jsExpr) {
  const r = await send('Runtime.evaluate', { expression: jsExpr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) console.error('eval 出错:', JSON.stringify(r.result.exceptionDetails).slice(0, 200));
  else console.error('eval ok:', JSON.stringify(r.result?.result?.value ?? '').slice(0, 120));
  await new Promise((s) => setTimeout(s, 3500));
}

const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
if (!shot.result?.data) { console.error('截图失败:', JSON.stringify(shot).slice(0, 300)); process.exit(1); }
const { writeFileSync } = await import('node:fs');
writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
console.log('OK ->', out);
ws.close();
process.exit(0);

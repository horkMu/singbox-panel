import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { HttpError, panelUrl, readBody, serveStatic } from '../lib/panel-http.mjs';

const root = fileURLToPath(new URL('../public/', import.meta.url));
const server = createServer(async (req, res) => {
  try {
    const { pathname } = panelUrl(req);
    if (pathname === '/json') {
      const body = await readBody(req, 32);
      return res.end(JSON.stringify(body));
    }
    await serveStatic(root, pathname, req, res);
  } catch (error) {
    res.statusCode = error instanceof HttpError ? error.status : 500;
    res.end();
  }
});

let base;
before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

test('the panel serves HTML and supports HEAD', async () => {
  const response = await fetch(base);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<html/i);
  const head = await fetch(base, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type'), /^text\/html/);
  assert.equal(await head.text(), '');
});

test('missing assets return 404', async () => {
  const response = await fetch(base + '/missing.css');
  assert.equal(response.status, 404);
});

test('JSON round-trips UTF-8 and accepts empty request bodies', async () => {
  const data = { name: '测试' };
  const response = await fetch(base + '/json', { method: 'POST', body: JSON.stringify(data) });
  assert.deepEqual(await response.json(), data);
  const empty = await fetch(base + '/json', { method: 'POST' });
  assert.deepEqual(await empty.json(), {});
});

test('invalid JSON and bodies beyond the declared limit have distinct responses', async () => {
  const invalid = await fetch(base + '/json', { method: 'POST', body: '[]' });
  assert.equal(invalid.status, 400);
  const large = await fetch(base + '/json', { method: 'POST', body: JSON.stringify({ data: 'a'.repeat(40) }) });
  assert.equal(large.status, 413);
});

test('local request origin must match the panel address', async () => {
  const allowed = await fetch(base, { headers: { Origin: base } });
  assert.equal(allowed.status, 200);
  await allowed.arrayBuffer();
  const otherPort = await fetch(base, { headers: { Origin: 'http://localhost:3000' } });
  assert.equal(otherPort.status, 403);
});

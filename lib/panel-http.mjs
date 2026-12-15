import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function panelUrl(req) {
  const host = req.headers.host?.toLowerCase();
  if (!host || !/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(host)) {
    throw new HttpError(403, '不允许的 Host');
  }
  const origin = req.headers.origin;
  if ((origin && origin !== `http://${host}`) || req.headers['sec-fetch-site'] === 'cross-site') {
    throw new HttpError(403, '不允许跨站访问');
  }
  if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.startsWith('/\\')) {
    throw new HttpError(400, '请求路径无效');
  }
  try {
    return new URL(req.url, `http://${host}`);
  } catch {
    throw new HttpError(400, '请求地址无效');
  }
}

export function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on('error', reject);
    req.on('data', (chunk) => {
      if (size > limit) return;
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        reject(new HttpError(413, '请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > limit) return;
      try {
        const body = size ? JSON.parse(Buffer.concat(chunks, size).toString('utf8')) : {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new Error('expected JSON object');
        }
        resolveBody(body);
      } catch {
        reject(new HttpError(400, '请求体必须为 JSON 对象'));
      }
    });
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

function isWithin(root, file) {
  const path = relative(root, file);
  return !!path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export async function serveStatic(root, pathname, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    throw new HttpError(405, '请求方法无效');
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, '请求路径无效');
  }
  const file = resolve(root, decoded === '/' ? 'index.html' : decoded.slice(1));
  if (!isWithin(root, file)) throw new HttpError(404, '文件不存在');

  let actual;
  try {
    const actualRoot = await realpath(root);
    actual = await realpath(file);
    if (!isWithin(actualRoot, actual) || !(await stat(actual)).isFile()) {
      throw new HttpError(404, '文件不存在');
    }
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EINVAL'].includes(error.code)) {
      throw new HttpError(404, '文件不存在');
    }
    throw error;
  }
  res.writeHead(200, {
    'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
    'x-content-type-options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end();
  await pipeline(createReadStream(actual), res);
}

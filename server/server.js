'use strict';
// 课堂听写台后端：零依赖 Node 服务。
//  - GET /api/questions  列出 AUDIO_DIR 里的 WAV（按文件名自然排序 = 出题顺序）
//  - GET /audio/<文件>   流式返回 WAV，支持 Range（浏览器音频拖动/预载需要）
//  - 其余路径            返回 dist/ 里的前端静态文件
// 音频与列表一律 no-store，老师换文件后刷新/重试能立刻拿到新内容。

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const PORT = Number(process.env.PORT || 8080);
const AUDIO_DIR = path.resolve(process.env.AUDIO_DIR || path.join(__dirname, '..', 'audio'));
const DIST_DIR = path.resolve(process.env.DIST_DIR || path.join(__dirname, '..', 'dist'));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function listQuestionNames() {
  const entries = await fsp.readdir(AUDIO_DIR, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile() && /\.wav$/i.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

async function serveAudio(req, res, name) {
  // 防目录穿越：只允许 AUDIO_DIR 下的单层 .wav 文件
  if (path.basename(name) !== name || !/\.wav$/i.test(name)) {
    return sendJson(res, 404, { error: 'not found' });
  }
  const file = path.join(AUDIO_DIR, name);
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat || !stat.isFile()) {
    return sendJson(res, 404, { error: 'not found' });
  }

  const headers = {
    'Content-Type': 'audio/wav',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  const size = stat.size;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');

  if (range) {
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${size}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file, { start, end }).pipe(res);
  }

  res.writeHead(200, { ...headers, 'Content-Length': size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

async function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.join(DIST_DIR, path.normalize(rel));
  if (file !== DIST_DIR && !file.startsWith(DIST_DIR + path.sep)) {
    return sendJson(res, 403, { error: 'forbidden' });
  }
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat || !stat.isFile()) {
    return sendJson(res, 404, { error: 'not found' });
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method not allowed' });
    }
    if (pathname === '/api/health') {
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/questions') {
      const names = await listQuestionNames();
      return sendJson(res, 200, {
        questions: names.map((name, id) => ({ id, name })),
      });
    }
    if (pathname.startsWith('/audio/')) {
      return await serveAudio(req, res, pathname.slice('/audio/'.length));
    }
    return await serveStatic(req, res, pathname);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
    else res.end();
  }
});

server.listen(PORT, () => {
  console.log(`课堂听写台已启动: http://localhost:${PORT}`);
  console.log(`音频目录: ${AUDIO_DIR}`);
  console.log(`静态目录: ${DIST_DIR}`);
});

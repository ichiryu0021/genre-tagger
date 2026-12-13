'use strict';

// 本地 HTTP 服务：给 WebView2 界面提供 API + SSE 进度流，同时托管 web/ 静态文件。
// 只监听 127.0.0.1，端口默认 7788；--port 0 时自动选空闲端口，
// 启动后打印一行 GENRE_TAGGER_PORT=<port> 给外壳进程解析。

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, dataDir, MODEL_DIR } = require('./paths');
const { runJob } = require('./pipeline');
const { probeFfmpeg } = require('./decode');
const { readJsonl, writeGenres, readTags } = require('./tags');
const { themeIds, labelFor, familyOf } = require('./labels');
const { expandInputs } = require('./scan');
const { newRunId } = require('./paths');
const pkg = require('../package.json');

const WEB_DIR = path.join(ROOT, 'web');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch (error) { reject(new Error(`JSON 解析失败：${error.message}`)); }
    });
    req.on('error', reject);
  });
}

function createServer() {
  const clients = new Set();
  const state = {
    job: null,
    controller: null,
    runId: null,
    startedAt: 0,
    lastSummary: null
  };

  function broadcast(event, payload) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of clients) {
      try { res.write(frame); } catch { clients.delete(res); }
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = url.pathname;
    try {
      if (route === '/api/health') {
        const ffmpeg = await probeFfmpeg();
        const model = path.join(MODEL_DIR, 'discogs-effnet-bsdynamic-1.onnx');
        return json(res, 200, {
          ok: true,
          version: pkg.version,
          node: process.version,
          ffmpeg: { ok: ffmpeg.ok, version: ffmpeg.version, path: ffmpeg.path },
          model: { ok: fs.existsSync(model), path: model },
          dataDir: dataDir(),
          busy: Boolean(state.job),
          job: state.job,
          lastSummary: state.lastSummary
        });
      }

      if (route === '/api/labels') {
        return json(res, 200, {
          labels: themeIds().map((id) => ({
            id, label: labelFor(id), family: familyOf(id), familyLabel: labelFor(familyOf(id))
          }))
        });
      }

      if (route === '/api/scan' && req.method === 'POST') {
        const body = await readBody(req);
        const paths = Array.isArray(body.paths) ? body.paths : [];
        const expanded = expandInputs(paths, {
          recursive: body.recursive !== false,
          limit: Number(body.limit) || 0
        });
        return json(res, 200, {
          total: expanded.files.length,
          warnings: expanded.warnings,
          preview: expanded.files.slice(0, 300).map((file) => ({
            path: file,
            name: path.basename(file),
            size: (() => { try { return fs.statSync(file).size; } catch { return 0; } })()
          }))
        });
      }

      if (route === '/api/run' && req.method === 'POST') {
        if (state.job) return json(res, 409, { error: '已有任务在跑，先停止或等它结束' });
        const body = await readBody(req);
        const paths = (Array.isArray(body.paths) ? body.paths : []).filter(Boolean);
        if (!paths.length) return json(res, 400, { error: '没有指定范围' });
        const controller = new AbortController();
        state.controller = controller;
        state.job = { phase: 'starting', index: 0, total: 0, file: '' };
        state.startedAt = Date.now();
        const runId = newRunId();

        const jobPromise = runJob(
          { runId, paths, options: { ...body.options, write: Boolean(body.options?.write) } },
          {
            signal: controller.signal,
            onStart: (payload) => {
              state.runId = payload.runId;
              state.job = { phase: 'running', index: 0, total: payload.total, file: '' };
              broadcast('start', { ...payload, runId: payload.runId });
            },
            onLog: (message) => broadcast('log', { message }),
            onFile: (row) => {
              state.job.index = row.index + 1;
              state.job.file = row.name;
              broadcast('file', row);
            },
            onProgress: (payload) => {
              state.job.phase = payload.phase;
              state.job.index = payload.index;
              state.job.file = path.basename(payload.file || '');
              broadcast('progress', payload);
            },
            onDone: (summary) => {
              state.lastSummary = summary;
              broadcast('done', summary);
            }
          }
        ).catch((error) => {
          broadcast('error', { message: error.message });
          return { summary: null };
        }).finally(() => {
          state.job = null;
          state.controller = null;
        });

        // 立即返回，任务在后台跑
        json(res, 202, { runId, accepted: true });
        void jobPromise;
        return undefined;
      }

      if (route === '/api/cancel' && req.method === 'POST') {
        if (state.controller) state.controller.abort();
        return json(res, 200, { ok: true });
      }

      if (route === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive'
        });
        res.write(`retry: 2000\n\n`);
        clients.add(res);
        if (state.job) res.write(`event: progress\ndata: ${JSON.stringify(state.job)}\n\n`);
        const keepAlive = setInterval(() => {
          try { res.write(': ping\n\n'); } catch { /* ignore */ }
        }, 15000);
        req.on('close', () => {
          clearInterval(keepAlive);
          clients.delete(res);
        });
        return undefined;
      }

      if (route === '/api/runs') {
        const dir = path.join(dataDir(), 'reports');
        const runs = [];
        if (fs.existsSync(dir)) {
          for (const name of fs.readdirSync(dir).filter((entry) => entry.endsWith('.json')).sort().reverse().slice(0, 50)) {
            try {
              const data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
              runs.push(data.summary);
            } catch { /* ignore */ }
          }
        }
        return json(res, 200, { runs });
      }

      if (route.startsWith('/api/report/')) {
        const parts = route.slice('/api/report/'.length).split('.');
        const runId = parts[0].replace(/[^0-9A-Za-z_-]/g, '');
        const ext = (parts[1] || 'json').toLowerCase();
        const file = path.join(dataDir(), 'reports', `${runId}.${ext}`);
        if (!fs.existsSync(file)) return json(res, 404, { error: '报告不存在' });
        res.writeHead(200, {
          'Content-Type': ext === 'csv' ? 'text/csv; charset=utf-8' : MIME['.json'],
          'Content-Disposition': `attachment; filename="${runId}.${ext}"`
        });
        return fs.createReadStream(file).pipe(res);
      }

      if (route === '/api/restore' && req.method === 'POST') {
        const body = await readBody(req);
        const runId = String(body.runId || '').replace(/[^0-9A-Za-z_-]/g, '');
        const dir = path.join(dataDir(), 'backups');
        const candidates = fs.existsSync(dir)
          ? fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort()
          : [];
        const target = runId ? `${runId}.jsonl` : candidates[candidates.length - 1];
        if (!target || !fs.existsSync(path.join(dir, target))) {
          return json(res, 404, { error: '没有找到该备份' });
        }
        const records = readJsonl(path.join(dir, target));
        let restored = 0;
        const failures = [];
        for (const record of records) {
          if (!record.path) continue;
          const result = writeGenres(record.path, record.genres || []);
          if (result.ok) restored += 1;
          else failures.push({ path: record.path, error: result.error });
        }
        return json(res, 200, { restored, failed: failures.length, failures: failures.slice(0, 20), backup: target });
      }

      if (route === '/api/backups') {
        const dir = path.join(dataDir(), 'backups');
        const files = fs.existsSync(dir)
          ? fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).sort().reverse()
          : [];
        return json(res, 200, {
          backups: files.map((name) => {
            const full = path.join(dir, name);
            let count = 0;
            try { count = readJsonl(full).length; } catch { /* ignore */ }
            return { name, runId: name.replace(/\.jsonl$/, ''), count, size: fs.statSync(full).size };
          })
        });
      }

      if (route === '/api/inspect' && req.method === 'POST') {
        const body = await readBody(req);
        const file = String(body.path || '');
        if (!file) return json(res, 400, { error: '缺少 path' });
        const tags = await readTags(file);
        return json(res, 200, { path: file, tags });
      }

      // 静态文件
      let filePath = route === '/' ? path.join(WEB_DIR, 'index.html') : path.join(WEB_DIR, route.replace(/^\/+/, ''));
      const resolved = path.resolve(filePath);
      if (!resolved.startsWith(path.resolve(WEB_DIR))) return json(res, 403, { error: 'forbidden' });
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        const ext = path.extname(resolved).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        return fs.createReadStream(resolved).pipe(res);
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return undefined;
    } catch (error) {
      if (!res.headersSent) json(res, 500, { error: error.message });
      return undefined;
    }
  });

  return server;
}

function parsePort(argv) {
  const index = argv.indexOf('--port');
  if (index >= 0 && argv[index + 1] !== undefined) return Number(argv[index + 1]);
  return Number(process.env.GENRE_TAGGER_PORT || 7788);
}

// 打包重建时，旧的原生库目录可能因为当时还被进程占用而残留（xxx.old）。
// 启动时顺手清掉，避免包越滚越大。
function cleanupStaleRuntime(root) {
  const stale = path.join(root, 'node_modules', 'onnxruntime-node.old');
  try {
    if (fs.existsSync(stale)) {
      fs.rmSync(stale, { recursive: true, force: true });
      console.log('已清理重建残留：node_modules/onnxruntime-node.old');
    }
  } catch {
    // 还被占用就下次再说
  }
}

if (require.main === module) {
  cleanupStaleRuntime(ROOT);
  const server = createServer();
  const port = parsePort(process.argv.slice(2));
  server.listen(port, '127.0.0.1', () => {
    const actual = server.address().port;
    console.log(`GENRE_TAGGER_PORT=${actual}`);
    console.log(`曲风测算工具已启动：http://127.0.0.1:${actual}`);
  });
  server.on('error', (error) => {
    console.error(`服务启动失败：${error.message}`);
    process.exit(1);
  });
}

module.exports = { createServer };

'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const core = require('./core');

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) reject(new Error('body too large')); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/') {
        return send(res, 200, fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8'), 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { ok: true, tool: 'HL-9' });
      if (req.method === 'POST' && url.pathname === '/api/check') {
        const body = JSON.parse(await readBody(req) || '{}');
        const targets = body.targetsText ? core.parseAnyTargets(body.targetsText)
          : (body.urls || []).map((u) => ({ url: core.normalizeUrl(u) }));
        if (!targets.length) return send(res, 400, { error: 'no targets given' });
        if (targets.length > 100) return send(res, 400, { error: 'at most 100 targets per run' });
        const results = await core.checkMany(targets, { concurrency: 8 });
        return send(res, 200, { summary: core.summarize(results), results });
      }
      if (req.method === 'POST' && url.pathname === '/api/tls') {
        const body = JSON.parse(await readBody(req) || '{}');
        if (!body.hostname) return send(res, 400, { error: 'hostname required' });
        return send(res, 200, await core.tlsExpiry(String(body.hostname).replace(/^https?:\/\//, '').split('/')[0]));
      }
      return send(res, 404, { error: 'not found' });
    } catch (err) {
      return send(res, 400, { error: String(err.message || err) });
    }
  });
}

function startServer(port = 4179) {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
module.exports = { createServer, startServer };

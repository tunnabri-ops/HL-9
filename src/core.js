'use strict';
const tls = require('node:tls');

function normalizeUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) throw new Error('empty URL');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s;
  const u = new URL(s);
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`unsupported protocol: ${u.protocol}`);
  return u.toString();
}

// Targets file: one URL per line, '#' comments, optional "name | url | expect=200 keyword=ok budget=800"
function parseTargets(text) {
  const out = [];
  let lineNo = 0;
  for (const line of String(text).split(/\r?\n/)) {
    lineNo += 1;
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const parts = t.split('|').map((p) => p.trim());
    let name = null, urlPart, optsPart = '';
    if (parts.length >= 2 && !/^[a-z]+=/i.test(parts[0]) && !parts[0].includes('://') && !parts[0].includes('.')) {
      name = parts[0]; urlPart = parts[1]; optsPart = parts.slice(2).join(' ');
    } else { urlPart = parts[0]; optsPart = parts.slice(1).join(' '); }
    const target = { name: name || null, url: normalizeUrl(urlPart) };
    for (const m of optsPart.matchAll(/(\w+)=([^\s]+)/g)) {
      const [, k, v] = m;
      const bad = (why) => { throw new Error(`targets line ${lineNo}: ${why}`); };
      if (k === 'expect') {
        target.expectStatus = v.split(',').map(Number);
        if (target.expectStatus.some((c) => !Number.isInteger(c) || c < 100 || c > 599)) {
          bad(`expect must be status codes like expect=200,204 (got "${v}")`);
        }
      } else if (k === 'keyword') {
        try { target.keyword = decodeURIComponent(v); } catch { bad(`keyword is not valid percent-encoding: "${v}"`); }
      } else if (k === 'budget' || k === 'timeout') {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) bad(`${k} must be a positive number of milliseconds (got "${v}")`);
        if (k === 'budget') target.budgetMs = n; else target.timeoutMs = n;
      } else if (k === 'retries') {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 5) bad(`retries must be an integer from 0 to 5 (got "${v}")`);
        target.retries = n;
      } else if (k === 'method') {
        target.method = v.toUpperCase();
        if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(target.method)) {
          bad(`unsupported method "${v}"`);
        }
      } else {
        bad(`unknown option "${k}" (known: expect, keyword, budget, timeout, method, retries)`);
      }
    }
    if (!target.name) target.name = new URL(target.url).host;
    out.push(target);
  }
  return out;
}

function parseTargetsJson(text) {
  const data = JSON.parse(text);
  const list = Array.isArray(data) ? data : data.targets;
  if (!Array.isArray(list)) throw new Error('JSON must be an array or { "targets": [...] }');
  return list.map((t) => {
    if (typeof t === 'string') return { name: new URL(normalizeUrl(t)).host, url: normalizeUrl(t) };
    const url = normalizeUrl(t.url);
    return { ...t, url, name: t.name || new URL(url).host };
  });
}

function parseAnyTargets(text) {
  return String(text).trim().startsWith('[') || String(text).trim().startsWith('{')
    ? parseTargetsJson(text) : parseTargets(text);
}

async function checkOnce(target, fetchImpl = fetch) {
  const url = normalizeUrl(target.url);
  const timeoutMs = target.timeoutMs || 10000;
  const started = Date.now();
  const result = {
    name: target.name || new URL(url).host, url, checkedAt: new Date().toISOString(),
    ok: false, status: null, latencyMs: null, error: null, reasons: [],
  };
  try {
    const res = await fetchImpl(url, {
      method: target.method || 'GET',
      redirect: target.followRedirects === false ? 'manual' : 'follow',
      headers: { 'user-agent': 'HL-9/1.0 endpoint-health-check', ...(target.headers || {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    result.status = res.status;
    result.finalUrl = res.url || url;
    let body = '';
    if (target.keyword && (target.method || 'GET') !== 'HEAD') body = await res.text();
    else if (res.body) { try { await res.body.cancel(); } catch { /* ignore */ } }
    result.latencyMs = Date.now() - started;
    const expected = target.expectStatus && target.expectStatus.length ? target.expectStatus : null;
    const statusOk = expected ? expected.includes(res.status) : res.status >= 200 && res.status < 400;
    if (!statusOk) result.reasons.push(`status ${res.status}${expected ? ` not in [${expected.join(', ')}]` : ' is not 2xx/3xx'}`);
    if (target.keyword && !body.includes(target.keyword)) result.reasons.push(`keyword "${target.keyword}" not found in body`);
    if (target.budgetMs && result.latencyMs > target.budgetMs) result.reasons.push(`latency ${result.latencyMs}ms over budget ${target.budgetMs}ms`);
    result.ok = result.reasons.length === 0;
  } catch (err) {
    result.latencyMs = Date.now() - started;
    result.error = err && err.name === 'TimeoutError' ? `timeout after ${timeoutMs}ms` : String(err && err.message || err);
    result.reasons.push(result.error);
  }
  return result;
}

// A single blip should not page anyone: with retries set, a failed check is
// repeated (default 500ms apart) and only the final result is reported,
// with `attempts` recording how many tries it took.
async function checkOne(target, fetchImpl = fetch) {
  const retries = Math.max(0, Math.min(5, Math.floor(target.retries || 0)));
  let result = await checkOnce(target, fetchImpl);
  let attempts = 1;
  while (!result.ok && attempts <= retries) {
    const delay = target.retryDelayMs == null ? 500 : Math.max(0, target.retryDelayMs);
    if (delay) await new Promise((r) => setTimeout(r, delay));
    result = await checkOnce(target, fetchImpl);
    attempts += 1;
  }
  result.attempts = attempts;
  return result;
}

async function checkMany(targets, { concurrency = 8, fetchImpl = fetch } = {}) {
  const results = new Array(targets.length);
  let next = 0;
  async function worker() {
    while (next < targets.length) {
      const i = next++;
      results[i] = await checkOne(targets[i], fetchImpl);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, targets.length || 1)) }, worker));
  return results;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function summarize(results) {
  const lat = results.map((r) => r.latencyMs).filter((v) => typeof v === 'number').sort((a, b) => a - b);
  const up = results.filter((r) => r.ok).length;
  return {
    total: results.length, up, down: results.length - up,
    uptimePct: results.length ? Math.round((up / results.length) * 10000) / 100 : null,
    latency: lat.length ? {
      min: lat[0], max: lat[lat.length - 1],
      avg: Math.round(lat.reduce((a, b) => a + b, 0) / lat.length),
      p50: percentile(lat, 50), p95: percentile(lat, 95),
    } : null,
  };
}

// History: JSON Lines, one check result per line.
function toHistoryLine(result) { return JSON.stringify(result); }
function parseHistory(text) {
  const records = [];
  String(text).split(/\r?\n/).forEach((l, i) => {
    if (!l.trim()) return;
    try { records.push(JSON.parse(l)); }
    catch { throw new Error(`history line ${i + 1}: invalid JSON`); }
  });
  return records;
}

function historyReport(records, { sinceMs = null } = {}) {
  const rows = sinceMs ? records.filter((r) => Date.parse(r.checkedAt) >= Date.now() - sinceMs) : records;
  const byUrl = new Map();
  for (const r of rows) {
    if (!byUrl.has(r.url)) byUrl.set(r.url, []);
    byUrl.get(r.url).push(r);
  }
  return [...byUrl.entries()].map(([url, list]) => {
    const s = summarize(list);
    const last = list[list.length - 1];
    // current streak: consecutive same ok value from the end
    let streak = 0;
    for (let i = list.length - 1; i >= 0 && list[i].ok === last.ok; i--) streak++;
    return { url, name: last.name, checks: list.length, uptimePct: s.uptimePct, latency: s.latency, lastOk: last.ok, lastCheckedAt: last.checkedAt, streak, streakState: last.ok ? 'up' : 'down' };
  }).sort((a, b) => a.uptimePct - b.uptimePct);
}

function tlsExpiry(hostname, port = 443, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: hostname, port, servername: hostname, timeout: timeoutMs }, () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      if (!cert || !cert.valid_to) return reject(new Error('no certificate presented'));
      const expiresAt = new Date(cert.valid_to);
      resolve({
        hostname, issuer: cert.issuer && (cert.issuer.O || cert.issuer.CN) || null,
        subject: cert.subject && cert.subject.CN || null,
        validFrom: new Date(cert.valid_from).toISOString(),
        expiresAt: expiresAt.toISOString(),
        daysLeft: Math.floor((expiresAt - Date.now()) / 86400000),
      });
    });
    socket.on('timeout', () => { socket.destroy(); reject(new Error(`TLS timeout after ${timeoutMs}ms`)); });
    socket.on('error', reject);
  });
}

function esc(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

function renderMarkdown(results, title = 'Endpoint health report') {
  const s = summarize(results);
  const lines = [`# ${title}`, '', `Checked ${results.length} endpoint(s): **${s.up} up, ${s.down} down** (${s.uptimePct}% up).`, ''];
  if (s.latency) lines.push(`Latency ms — min ${s.latency.min}, avg ${s.latency.avg}, p50 ${s.latency.p50}, p95 ${s.latency.p95}, max ${s.latency.max}.`, '');
  lines.push('| Endpoint | Status | Latency | Result |', '|---|---|---|---|');
  for (const r of results) {
    lines.push(`| ${r.name} (${r.url}) | ${r.status ?? '—'} | ${r.latencyMs ?? '—'}ms | ${r.ok ? '✅ up' : '❌ ' + r.reasons.join('; ')} |`);
  }
  return lines.join('\n') + '\n';
}

function renderHtml(results, title = 'Endpoint health report') {
  const s = summarize(results);
  const rows = results.map((r) => `<tr class="${r.ok ? 'up' : 'down'}"><td>${esc(r.name)}<br><small>${esc(r.url)}</small></td><td>${r.status ?? '—'}</td><td>${r.latencyMs ?? '—'} ms</td><td>${r.ok ? 'Up' : 'Down: ' + esc(r.reasons.join('; '))}</td></tr>`).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem;color:#111}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:.5rem;text-align:left}tr.down{background:#fff1f1}tr.up{background:#f2fff4}small{color:#666}</style></head>
<body><h1>${esc(title)}</h1><p>${s.up}/${s.total} up (${s.uptimePct}%)${s.latency ? ` · latency avg ${s.latency.avg}ms, p95 ${s.latency.p95}ms` : ''}</p>
<table><thead><tr><th>Endpoint</th><th>Status</th><th>Latency</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table></body></html>\n`;
}

module.exports = { normalizeUrl, parseTargets, parseTargetsJson, parseAnyTargets, checkOne, checkMany, percentile, summarize, toHistoryLine, parseHistory, historyReport, tlsExpiry, renderMarkdown, renderHtml, esc };

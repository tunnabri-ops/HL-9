'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const core = require('../src/core');
const { startServer } = require('../src/server');

let server, base;
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/ok') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('all ok here'); }
    else if (req.url === '/slow') setTimeout(() => { res.writeHead(200); res.end('slow'); }, 120);
    else if (req.url === '/redir') { res.writeHead(302, { location: '/ok' }); res.end(); }
    else { res.writeHead(500); res.end('boom'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test('normalizeUrl adds https and rejects bad protocols', () => {
  assert.equal(core.normalizeUrl('example.com'), 'https://example.com/');
  assert.throws(() => core.normalizeUrl('ftp://x.test'), /unsupported protocol/);
});
test('parseTargets reads names, options and comments', () => {
  const t = core.parseTargets('# c\nAPI | https://api.example.com/health | expect=200,204 keyword=ok budget=800\nhttps://example.com\n');
  assert.equal(t.length, 2);
  assert.deepEqual(t[0].expectStatus, [200, 204]);
  assert.equal(t[0].keyword, 'ok');
  assert.equal(t[0].budgetMs, 800);
  assert.equal(t[1].name, 'example.com');
});
test('parseTargetsJson accepts arrays and objects', () => {
  assert.equal(core.parseTargetsJson('["example.com"]')[0].url, 'https://example.com/');
  assert.equal(core.parseTargetsJson('{"targets":[{"url":"https://a.test","name":"A"}]}')[0].name, 'A');
});
test('checkOne passes a healthy endpoint', async () => {
  const r = await core.checkOne({ url: `${base}/ok`, keyword: 'ok' });
  assert.equal(r.ok, true); assert.equal(r.status, 200); assert.ok(r.latencyMs >= 0);
});
test('checkOne fails on wrong status', async () => {
  const r = await core.checkOne({ url: `${base}/err` });
  assert.equal(r.ok, false); assert.match(r.reasons[0], /status 500/);
});
test('checkOne honours expected status list', async () => {
  const r = await core.checkOne({ url: `${base}/err`, expectStatus: [500] });
  assert.equal(r.ok, true);
});
test('checkOne fails on missing keyword', async () => {
  const r = await core.checkOne({ url: `${base}/ok`, keyword: 'missing' });
  assert.equal(r.ok, false); assert.match(r.reasons[0], /keyword/);
});
test('checkOne fails over latency budget', async () => {
  const r = await core.checkOne({ url: `${base}/slow`, budgetMs: 10 });
  assert.equal(r.ok, false); assert.match(r.reasons.join(' '), /over budget/);
});
test('checkOne follows redirects by default', async () => {
  const r = await core.checkOne({ url: `${base}/redir` });
  assert.equal(r.ok, true); assert.equal(r.status, 200);
});
test('checkOne reports connection errors, never throws', async () => {
  const r = await core.checkOne({ url: 'http://127.0.0.1:1/', timeoutMs: 2000 });
  assert.equal(r.ok, false); assert.ok(r.error);
});
test('checkOne times out', async () => {
  const r = await core.checkOne({ url: `${base}/slow`, timeoutMs: 20 });
  assert.equal(r.ok, false); assert.match(r.error, /timeout/);
});
test('checkMany preserves order under concurrency', async () => {
  const rs = await core.checkMany([{ url: `${base}/ok` }, { url: `${base}/err` }, { url: `${base}/ok` }], { concurrency: 2 });
  assert.deepEqual(rs.map((r) => r.ok), [true, false, true]);
});
test('summarize computes uptime and percentiles', () => {
  const s = core.summarize([
    { ok: true, latencyMs: 10 }, { ok: true, latencyMs: 20 }, { ok: false, latencyMs: 100 }, { ok: true, latencyMs: 30 },
  ]);
  assert.equal(s.up, 3); assert.equal(s.uptimePct, 75);
  assert.equal(s.latency.p50, 20); assert.equal(s.latency.max, 100);
});
test('percentile handles empty input', () => assert.equal(core.percentile([], 95), null));
test('history round-trip and report streaks', () => {
  const recs = [
    { name: 'A', url: 'https://a.test/', ok: true, latencyMs: 10, checkedAt: '2027-01-01T00:00:00Z' },
    { name: 'A', url: 'https://a.test/', ok: false, latencyMs: 50, checkedAt: '2027-01-01T01:00:00Z' },
    { name: 'A', url: 'https://a.test/', ok: false, latencyMs: 60, checkedAt: '2027-01-01T02:00:00Z' },
  ];
  const parsed = core.parseHistory(recs.map(core.toHistoryLine).join('\n'));
  const [row] = core.historyReport(parsed);
  assert.equal(row.checks, 3); assert.equal(row.streak, 2); assert.equal(row.streakState, 'down');
  assert.ok(Math.abs(row.uptimePct - 33.33) < 0.01);
});
test('renderMarkdown lists endpoints and summary', async () => {
  const md = core.renderMarkdown([await core.checkOne({ url: `${base}/ok` })]);
  assert.match(md, /1 up, 0 down/); assert.match(md, /127\.0\.0\.1/);
});
test('renderHtml escapes user text', () => {
  const html = core.renderHtml([{ name: '<script>x</script>', url: 'https://a.test/', ok: true, status: 200, latencyMs: 5, reasons: [] }]);
  assert.ok(!html.includes('<script>x</script>'));
  assert.match(html, /&lt;script&gt;/);
});
test('studio API checks targets and serves the page', async () => {
  const srv = await startServer(0);
  try {
    const port = srv.address().port;
    const page = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(page, /HL-9/);
    const res = await fetch(`http://127.0.0.1:${port}/api/check`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ urls: [`${base}/ok`, `${base}/err`] }),
    });
    const data = await res.json();
    assert.equal(data.summary.up, 1); assert.equal(data.summary.down, 1);
  } finally { srv.close(); }
});
test('studio API rejects empty target lists', async () => {
  const srv = await startServer(0);
  try {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/check`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(res.status, 400);
  } finally { srv.close(); }
});
test('tlsExpiry rejects unreachable hosts instead of hanging', async () => {
  await assert.rejects(() => core.tlsExpiry('127.0.0.1', 1, 2000));
});
test('parseTargets rejects bad options with the line number', () => {
  assert.throws(() => core.parseTargets('https://a.test | expect=ok'), /line 1: expect/);
  assert.throws(() => core.parseTargets('# c\nhttps://a.test | budget=-5'), /line 2: budget/);
  assert.throws(() => core.parseTargets('https://a.test | bogus=1'), /unknown option "bogus"/);
  assert.throws(() => core.parseTargets('https://a.test | method=FETCH'), /unsupported method/);
});
test('parseHistory names the broken line', () => {
  assert.throws(() => core.parseHistory('{"ok":true}\nnot json\n'), /history line 2/);
});
test('checkOne retries a failing endpoint and reports attempts', async () => {
  let calls = 0;
  const flaky = async () => {
    calls += 1;
    const status = calls < 3 ? 500 : 200;
    return { status, url: 'https://a.test/', text: async () => 'ok', body: null };
  };
  const r = await core.checkOne({ url: 'https://a.test/', retries: 2, retryDelayMs: 0 }, flaky);
  assert.equal(r.ok, true); assert.equal(r.attempts, 3); assert.equal(calls, 3);
});
test('checkOne does not retry a passing endpoint', async () => {
  let calls = 0;
  const ok = async () => { calls += 1; return { status: 200, url: 'https://a.test/', text: async () => '', body: null }; };
  const r = await core.checkOne({ url: 'https://a.test/', retries: 3, retryDelayMs: 0 }, ok);
  assert.equal(r.attempts, 1); assert.equal(calls, 1);
  assert.equal(core.parseTargets('https://a.test | retries=2')[0].retries, 2);
  assert.throws(() => core.parseTargets('https://a.test | retries=9'), /retries/);
});

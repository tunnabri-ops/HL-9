#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const core = require('./core');

const HELP = `HL-9 — endpoint health & latency monitor (zero dependencies)

Usage:
  hl9 check <url...>                  Check one or more URLs
  hl9 check --file targets.txt        Check targets from a file (text or JSON)
      --json                          Machine-readable output
      --report report.md|.html        Also write a report file
      --history history.jsonl         Append results to a JSONL history file
      --concurrency 8                 Parallel checks (default 8)
  hl9 watch --file targets.txt --every 60 [--history h.jsonl]
                                      Re-check every N seconds (Ctrl+C to stop)
  hl9 history history.jsonl [--days 7]  Uptime / latency report from history
  hl9 tls <hostname>                  Show TLS certificate expiry
  hl9 init [targets.txt]              Write a sample targets file
  hl9 serve [--port 4179]             Local web studio on 127.0.0.1

Exit code: 0 when every endpoint is up, 1 when any is down, 2 on usage errors.
Targets file lines:  name | https://example.com | expect=200 keyword=ok budget=800
`;

function flag(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
function positional(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) { if (args[i] !== '--json') i++; continue; }
    out.push(args[i]);
  }
  return out;
}

function printResults(results) {
  for (const r of results) {
    console.log(`${r.ok ? 'UP  ' : 'DOWN'} ${r.name} ${r.url} status=${r.status ?? '-'} ${r.latencyMs ?? '-'}ms${r.ok ? '' : ' — ' + r.reasons.join('; ')}`);
  }
  const s = core.summarize(results);
  console.log(`\n${s.up}/${s.total} up (${s.uptimePct}%)${s.latency ? ` · latency min ${s.latency.min}ms avg ${s.latency.avg}ms p95 ${s.latency.p95}ms max ${s.latency.max}ms` : ''}`);
}

async function loadTargets(args) {
  const file = flag(args, '--file');
  if (file) return core.parseAnyTargets(fs.readFileSync(file, 'utf8'));
  const urls = positional(args);
  if (!urls.length) throw new Error('give at least one URL or --file targets.txt');
  return urls.map((u) => ({ url: core.normalizeUrl(u), name: new URL(core.normalizeUrl(u)).host }));
}

async function runCheck(args) {
  const targets = await loadTargets(args);
  const results = await core.checkMany(targets, { concurrency: Number(flag(args, '--concurrency') || 8) });
  if (args.includes('--json')) console.log(JSON.stringify({ summary: core.summarize(results), results }, null, 2));
  else printResults(results);
  const report = flag(args, '--report');
  if (report) fs.writeFileSync(report, report.endsWith('.html') ? core.renderHtml(results) : core.renderMarkdown(results));
  const history = flag(args, '--history');
  if (history) fs.appendFileSync(history, results.map(core.toHistoryLine).join('\n') + '\n');
  return results.every((r) => r.ok) ? 0 : 1;
}

async function main(argv) {
  const [cmd, ...args] = argv;
  try {
    if (!cmd || cmd === '--help' || cmd === '-h') { console.log(HELP); return 0; }
    if (cmd === 'check') return await runCheck(args);
    if (cmd === 'watch') {
      const every = Number(flag(args, '--every') || 60);
      if (!(every >= 5)) throw new Error('--every must be at least 5 seconds');
      console.log(`Watching every ${every}s — Ctrl+C to stop.`);
      for (;;) {
        console.log(`\n[${new Date().toISOString()}]`);
        await runCheck(args);
        await new Promise((r) => setTimeout(r, every * 1000));
      }
    }
    if (cmd === 'history') {
      const file = positional(args)[0];
      if (!file) throw new Error('usage: hl9 history <history.jsonl> [--days 7]');
      const days = flag(args, '--days');
      const report = core.historyReport(core.parseHistory(fs.readFileSync(file, 'utf8')), days ? { sinceMs: Number(days) * 86400000 } : {});
      if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
      else for (const r of report) console.log(`${r.lastOk ? 'UP  ' : 'DOWN'} ${r.name} ${r.url} uptime=${r.uptimePct}% checks=${r.checks} streak=${r.streak} ${r.streakState}${r.latency ? ` avg=${r.latency.avg}ms p95=${r.latency.p95}ms` : ''}`);
      return report.every((r) => r.lastOk) ? 0 : 1;
    }
    if (cmd === 'tls') {
      const host = positional(args)[0];
      if (!host) throw new Error('usage: hl9 tls <hostname>');
      const info = await core.tlsExpiry(host.replace(/^https?:\/\//, '').split('/')[0]);
      console.log(JSON.stringify(info, null, 2));
      return info.daysLeft >= 0 ? 0 : 1;
    }
    if (cmd === 'init') {
      const file = positional(args)[0] || 'targets.txt';
      if (fs.existsSync(file)) throw new Error(`${file} already exists`);
      fs.writeFileSync(file, '# name | url | options\nExample | https://example.com | expect=200 budget=2000\n');
      console.log(`Wrote ${file}`);
      return 0;
    }
    if (cmd === 'serve') {
      const { startServer } = require('./server');
      const port = Number(flag(args, '--port') || 4179);
      const server = await startServer(port);
      console.log(`HL-9 studio: http://127.0.0.1:${server.address().port}`);
      return await new Promise(() => {}); // run until Ctrl+C
    }
    console.error(`Unknown command: ${cmd}\n\n${HELP}`);
    return 2;
  } catch (err) {
    console.error(`Error: ${err.message}`);
    return 2;
  }
}

if (require.main === module) main(process.argv.slice(2)).then((code) => { if (code !== undefined) process.exitCode = code; });
module.exports = { main, HELP };

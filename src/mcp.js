#!/usr/bin/env node
'use strict';
// Minimal MCP stdio server (JSON-RPC 2.0, newline-delimited). Zero dependencies.
const readline = require('node:readline');
const core = require('./core');

const TOOLS = [
  { name: 'check_url', description: 'Check one endpoint: status, latency, expected status, keyword, latency budget.', inputSchema: { type: 'object', properties: { url: { type: 'string' }, expectStatus: { type: 'array', items: { type: 'number' } }, keyword: { type: 'string' }, budgetMs: { type: 'number' }, timeoutMs: { type: 'number' } }, required: ['url'] } },
  { name: 'check_many', description: 'Check many endpoints concurrently and summarise uptime/latency.', inputSchema: { type: 'object', properties: { urls: { type: 'array', items: { type: 'string' } }, targetsText: { type: 'string' }, concurrency: { type: 'number' } } } },
  { name: 'parse_targets', description: 'Parse a targets file (text or JSON) into structured targets.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
  { name: 'history_report', description: 'Uptime/latency/streak report from JSONL history text.', inputSchema: { type: 'object', properties: { historyText: { type: 'string' }, days: { type: 'number' } }, required: ['historyText'] } },
  { name: 'tls_expiry', description: 'TLS certificate expiry for a hostname.', inputSchema: { type: 'object', properties: { hostname: { type: 'string' } }, required: ['hostname'] } },
];

async function callTool(name, args = {}) {
  if (name === 'check_url') return core.checkOne(args);
  if (name === 'check_many') {
    const targets = args.targetsText ? core.parseAnyTargets(args.targetsText) : (args.urls || []).map((u) => ({ url: core.normalizeUrl(u) }));
    const results = await core.checkMany(targets, { concurrency: args.concurrency || 8 });
    return { summary: core.summarize(results), results };
  }
  if (name === 'parse_targets') return core.parseAnyTargets(args.text);
  if (name === 'history_report') return core.historyReport(core.parseHistory(args.historyText), args.days ? { sinceMs: args.days * 86400000 } : {});
  if (name === 'tls_expiry') return core.tlsExpiry(String(args.hostname).replace(/^https?:\/\//, '').split('/')[0]);
  throw new Error(`unknown tool: ${name}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
  const fail = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message } }) + '\n');
  try {
    if (msg.method === 'initialize') reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'hl9', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply({ tools: TOOLS });
    else if (msg.method === 'tools/call') {
      const out = await callTool(msg.params.name, msg.params.arguments);
      reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
    } else if (msg.id !== undefined) fail(`method not found: ${msg.method}`);
  } catch (err) { fail(String(err.message || err)); }
});

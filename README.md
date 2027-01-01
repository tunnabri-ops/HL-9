# HL-9 — Endpoint Health & Latency Monitor

Check whether your sites and APIs are actually up — status code, response
latency, expected content, and a latency budget — from one zero-dependency
Node.js tool. CLI for scripts and CI, watch mode for a terminal dashboard,
JSONL history for uptime reports, a local web studio, and an MCP server for
AI agents.

Inspired by [martinezehw992/kping](https://github.com/martinezehw992/kping).
This is an original implementation; no code was copied.

## Install

Requires Node.js 18 or newer. No dependencies to install.

```bash
git clone https://github.com/tunnabri-ops/HL-9.git
cd HL-9
node src/cli.js check https://example.com
```

## Usage

```bash
# Check URLs directly (exit code 1 if anything is down — CI-friendly)
node src/cli.js check https://example.com https://api.example.com/health

# Check a targets file, write a report, append to history
node src/cli.js check --file examples/targets.txt --report report.md --history history.jsonl

# Machine-readable output
node src/cli.js check --file targets.txt --json

# Re-check every 60 seconds
node src/cli.js watch --file targets.txt --every 60 --history history.jsonl

# Uptime / latency / streak report from history
node src/cli.js history history.jsonl --days 7

# TLS certificate expiry
node src/cli.js tls example.com

# Local web studio (binds 127.0.0.1 only)
node src/cli.js serve --port 4179
```

## Targets file

One target per line; `#` starts a comment. Options are optional:

```
# name | url | options
API     | https://api.example.com/health | expect=200,204 keyword=ok budget=800
Website | https://example.com            | expect=200 budget=3000
https://status.example.com
```

- `expect` — accepted status codes (default: any 2xx/3xx after redirects)
- `keyword` — text that must appear in the response body
- `budget` — maximum acceptable latency in milliseconds
- `timeout` — per-target timeout in milliseconds (default 10000)
- `method` — HTTP method (default `GET`)
- `retries` — re-check a failing endpoint up to N more times (0–5, default 0),
  so one transient blip does not fail CI; the result records `attempts`

Unknown options and malformed values are rejected with the line number,
so a typo in CI fails loudly instead of silently checking the wrong thing.

JSON targets are also accepted: an array of URL strings or objects, or
`{ "targets": [...] }` with the same fields (`url`, `name`, `expectStatus`,
`keyword`, `budgetMs`, `timeoutMs`, `method`, `headers`).

## What a check verifies

Each result records the final status code, total latency, and every failed
rule as a plain reason (`status 500 is not 2xx/3xx`, `keyword "ok" not found
in body`, `latency 1240ms over budget 800ms`, timeouts, DNS/connection
errors). Checks run concurrently (default 8, `--concurrency` to change) and
results keep input order. Summaries report up/down counts and latency
min/avg/p50/p95/max.

History is plain JSON Lines — one result per line — so it diffs, greps, and
commits cleanly. `hl9 history` turns it into per-endpoint uptime percentage,
average/p95 latency, and the current up/down streak.

## MCP server (AI agents)

```bash
node src/mcp.js
```

Tools: `check_url`, `check_many`, `parse_targets`, `history_report`,
`tls_expiry`. See `SKILL.md` for agent guidance.

## Honest limits

- Latency is total request time from this machine, not server-side timing,
  and there is no per-phase (DNS/TLS/TTFB) breakdown.
- This is a checker, not a hosted monitor: no alerting, no status page, and
  watch mode only runs while the process runs. Pair it with cron/CI and the
  exit code, or your own notifier.
- `tls` opens a direct TLS connection to port 443; behind an HTTP-only
  proxy it cannot reach the host and will report an error.
- Keyword checks read the whole response body; do not point them at huge
  downloads.

## Tests

```bash
npm test   # 24 tests, node:test, no network beyond localhost
```

## License

MIT

# HL-9 — agent skill

Use HL-9 to verify that websites/APIs are up before claiming a deploy worked,
or to produce an uptime report from recorded history.

## Commands

- Check: `node src/cli.js check <url...> [--json]` — exit 0 = all up, 1 = something down.
- Targets file: `node src/cli.js check --file targets.txt --history history.jsonl`
- History report: `node src/cli.js history history.jsonl --days 7 [--json]`
- TLS expiry: `node src/cli.js tls <hostname>`
- MCP: `node src/mcp.js` — tools `check_url`, `check_many`, `parse_targets`, `history_report`, `tls_expiry`.

## Rules

- Report the actual status/latency/reasons returned; never claim "up" from a
  redirect or a landing page alone — use `expect` and `keyword` for the real
  health condition.
- A down result with a network error may mean this machine cannot reach the
  host (proxy/firewall); say so instead of declaring the site down.

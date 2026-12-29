# nt-mcp

An MCP server for NinjaTrader 8. It lets Claude, Codex or any other MCP client read accounts, positions, orders,
fills, charts and historical bars, run Strategy Analyzer backtests, compile NinjaScript, and place orders behind a
two-step confirmation. Written in TypeScript, MIT licence, maintained by [HuntersAlgo](https://github.com/HuntersAlgo).

> **This is one half of a pair.** The server talks to `HunterMcpBridge`, a NinjaScript AddOn running inside
> NinjaTrader. That AddOn is not public yet, and without it every tool answers with an error saying the bridge is
> missing. You can build the server, run its tests and read the code today. You cannot connect it to NinjaTrader
> unless you have the AddOn or write one that answers the same local requests. The backtest tools also need a second
> AddOn, `HunterSARunner`, which is not public either.

Not affiliated with or endorsed by NinjaTrader.

## Read this before enabling trading

This can place real orders and lose real money. The safeguards are deliberate
and there are several, because one is not enough:

1. **The AddOn only listens on 127.0.0.1.** Nothing off this machine can reach it.
2. **Trading is off in the AddOn's generated config.** Turning it on is an edit
   you make by hand, in a file on this machine. There is no API for it, on
   purpose.
3. **Placing an order takes two calls.** `nt_prepare_order` validates it and
   returns a description plus a single-use token, and sends nothing. Only
   `nt_confirm_order`, quoting that exact token *and* that exact description,
   submits. That proves the model read what it is confirming. It does not prove
   the model showed it to you, so keep your client's approval prompt on for
   `nt_confirm_order`.
4. **The account is an allowlist**, and a live account needs a second switch on
   top of that.
5. **Maximum quantity per order**, checked twice.
6. **Everything is journalled** to `Documents\NinjaTrader 8\HunterMcp\journal.log`.

None of that makes it safe to leave unattended. Read the summary before you
approve it.

## Setup

**1. Have the AddOn running.** `HunterMcpBridge.cs` goes in
`Documents\NinjaTrader 8\bin\Custom\AddOns\` and is compiled with F5 in the
NinjaScript Editor. On its first start it writes
`Documents\NinjaTrader 8\HunterMcp\config.json` with a random token and trading
disabled.

**2. Build this.**

```bash
npm install && npm run build && npm test
```

**3. Register it with Claude Code.**

```bash
claude mcp add ninjatrader --scope user -- node C:\path\to\nt-mcp\dist\index.js
```

No token goes in that command. The server reads the AddOn's config file directly,
so there is one copy of the token and it cannot drift.

**4. Check it.** Ask Claude to call `nt_health`, or run the read-only smoke test
against a running NinjaTrader:

```bash
npm run smoke
```

## Enabling order placement

Edit `Documents\NinjaTrader 8\HunterMcp\config.json` and restart NinjaTrader:

```json
"trading": {
  "enabled": true,
  "allowLiveAccounts": false,
  "allowedAccounts": ["Sim101"],
  "maxQuantity": 2,
  "confirmTimeoutSeconds": 60
}
```

Leave `allowLiveAccounts` false until you have watched it place and cancel orders
on `Sim101` and are satisfied with what it does. Simulation is decided by the
connection's provider, not by the account being named `Sim101`, so renaming an
account does not get past it.

## Tools

| Tool | What it does |
| --- | --- |
| `nt_health` | Bridge reachable, accounts, and what the trading gates are set to |
| `nt_accounts` | Balances, P/L, buying power, simulation or live |
| `nt_positions` | Open positions |
| `nt_orders` | Orders and their states. Filters: `state`, `since`, `limit` |
| `nt_executions` | Recent fills. Filters: `since`, `instrument` |
| `nt_instrument` | Tick size, point value, currency, expiry, bid/ask/last |
| `nt_bars` | Historical OHLCV from NinjaTrader's own data, with the time zone of its stamps |
| `nt_data_coverage` | Missing days, gaps and bad bars in the stored 1-minute data. Read-only |
| `nt_prepare_order` | Describes an order and returns a token. **Sends nothing** |
| `nt_confirm_order` | Submits a prepared order. **Real order** |
| `nt_cancel_orders` | Cancels working orders. Cancel-all is refused while a position is open unless `allowWithOpenPosition: true` |
| `nt_flatten` | Closes positions at market. **Real orders** |
| `nt_backtest` | Queues Strategy Analyzer backtests (needs the HunterSARunner AddOn) |
| `nt_backtest_status` | State and results of queued backtests: trades, net, drawdown, profit factor, win rate, last 6 months, and whether the figures are gross |
| `nt_backtest_queue` | What the runner is working on and what is waiting |
| `nt_backtest_cancel` | Takes waiting backtests out of the queue. Cannot stop one that has started |
| `nt_install` | Copies a `.cs` file into `bin/Custom`, compiles, verifies the build, lists what needs a reload |

The table is not the full list; `npm test` prints every tool the server advertises.

### One format per concept

- **Dates** are `yyyy-MM-dd`. `yyyyMMdd` is accepted everywhere too. The exports also take a time of day
  (`yyyy-MM-ddTHH:mm:ss` or `yyyyMMddHHmmss`). All of them are NinjaTrader local time.
- **Strategy names** default to the `HuntersAlgos` namespace. They are the class with its folder namespace, `HuntersAlgos.HunterEMA_NT`, or `.Name` for a class in
  the root namespace. A bare `Name`, `.HuntersAlgos.Name` and the full `NinjaTrader.NinjaScript.Strategies.` name are
  accepted and turned into that form.
- **Bar size** is `barsValue` on `nt_strategy_start` and `nt_backtest`. `barsMinutes` still works on
  `nt_strategy_start`; it was never only minutes.
- **Time zone.** `nt_bars`, the exports and `nt_data_coverage` return `timeZone` and `timeZoneNote`. The bridge does
  not report NinjaTrader's Tools > Options zone, so the value is the one HunterSARunner last recorded on disk, or
  `unknown`. Treat it as a prompt to check, not as proof.

### Read-only profile

`node dist/index.js --readonly` registers only the tools that change nothing in NinjaTrader and write no file: no
orders, cancels, flatten, strategy start or stop, chart edits, compile, install, exports, history reload or backtest
runs. Use it for a client that should watch and never act.

```json
{
  "mcpServers": {
    "ninjatrader-readonly": {
      "command": "node",
      "args": ["C:\\path\\to\\nt-mcp\\dist\\index.js", "--readonly"]
    }
  }
}
```

It can be combined with `--codex`, which then loses its guarded compile.

## Tests

`npm test` starts the server with a deliberately unreachable bridge and checks
the MCP surface: that every tool is advertised, that the dangerous ones
are annotated dangerous and say so in words, that `nt_prepare_order` is *not*
annotated destructive (it sends nothing, and a client that prompted for it too
would train you to click through both halves of the gate), that an unreachable
bridge produces a readable error rather than a dead server, and that a
confirmation token this session never issued is refused before anything reaches
NinjaTrader. It also lists every tool as read-only or mutating and checks that
neither `--codex` nor `--readonly` exposes a mutating one (Codex keeps only its
guarded compile). The rest (cancel-all guard, date and name forms, list filters,
backtest results, queue and cancel, data coverage, install) is tested on fixed
data with a mocked bridge. It needs no platform.

`npm run smoke` needs NinjaTrader running and exercises the read endpoints for
real. It never touches an order endpoint.

Neither one proves an order behaves correctly. That is what `Sim101` is for.

## Troubleshooting

**"No HunterMcp config found"** — NinjaTrader has not run the AddOn. Compile it
(F5) and restart. If your Documents folder is redirected somewhere unusual, set
`HUNTER_MCP_CONFIG` to the file's path.

**"Cannot reach the HunterMcpBridge AddOn"** — NinjaTrader is closed, or the AddOn
failed to start. Check NinjaTrader's Output window for a `HunterMcpBridge:` line;
it says either the port it is listening on or why it could not.

**"Protocol mismatch"** — the server and the AddOn are out of step. Update the
older one.

**"trading is disabled in ..."** — working as designed. See above.

## Codex development profile

Start the local stdio server with `node dist/index.js --codex` after `npm run build`. This profile exposes 18 read-only tools and one guarded compile. It omits order placement, cancellation, flattening, strategy changes, chart writes, screenshots, exports and data reloads. Existing clients without the flag retain their original controls. The local bridge handles authentication as before. No token belongs in the Codex settings.

1. Use `nt_health` and `nt_preflight` before any edit in the NinjaTrader compile tree. An external edit may trigger a native rebuild. Preflight inspects all accounts visible to the AddOn, including simulation. It never closes a position or disables a strategy.
2. `nt_compile` checks again immediately before sending F5. It refuses enabled strategies, positions, unfinished orders, an ongoing compile or incomplete replies. This is a point-in-time check, not an atomic trading lock. Allow 260 seconds for the tool. A timeout does not imply a failed compile. Check `nt_compile_status` before retrying.
3. A successful build can restart the bridge while the previous worker is still writing its final result. The restart must be newer than the matching compile start. A restart alone cannot demonstrate that an individual strategy loaded.
4. Call `nt_verify_build` with a relative source path such as `Strategies/MyStrategy.cs` and property names such as `StopTicks` and `TargetTicks`. It looks for the debug ID, source path, source checksum and property getters in the local DLL and PDB. These are byte-level checks against the entire assembly. They do not prove chart behavior, broker execution or Strategy Analyzer parity.

The API listens locally. Do not forward it to a network or copy its credentials. A freshly opened Codex session may be needed after registration.

## What is proven

`npm test` covers the server on fixed data with a mocked bridge. The newest tools (`nt_install`,
`nt_data_coverage`, the backtest queue, the list filters and `--readonly`) have only been tested that way, not
against a running NinjaTrader. Watch everything on `Sim101` first.

Trading futures can lose more than you deposit. This is software, not advice.

## Licence

[MIT](LICENSE).

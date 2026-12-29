/**
 * Tests the MCP surface with a real client over stdio, without NinjaTrader.
 *
 * What it can prove without the platform running: the server starts, advertises
 * the tools it should, marks the dangerous ones dangerous, and fails readably
 * rather than crashing when the bridge is unreachable. What it cannot prove is
 * that any of them return the right thing — that is what `npm run smoke` is for,
 * and it needs NinjaTrader.
 *
 *   npm run build && npm test
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

import { backtestQueue, backtestStatus, cancelBacktests, lastSixMonths, queueBacktests, readTrades, runnerRoot } from "./backtest.js";

import { Bridge } from "./bridge.js";
import { compactStamp, dashedDate, isoStamp, nextDay, strategyName } from "./format.js";
import { analyseMinutes, clock, fetchMinutes, historyStatus, runnerTimeZone } from "./coverage.js";
import { install } from "./install.js";
import { cancelOrders, filterExecutions, filterOrders } from "./orders.js";
import { compile, preflight, reloaded, verifyBuild } from "./compile.js";

const here = dirname(fileURLToPath(import.meta.url));

let passed = 0;
let failed = 0;

function assert(name: string, condition: boolean, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${name}${detail ? `  ${detail}` : ""}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? `  ${detail}` : ""}`);
  }
}

const READ_ONLY = [
  "nt_health",
  "nt_preflight",
  "nt_verify_build",
  "nt_compile_status",
  "nt_indicators",
  "nt_accounts",
  "nt_positions",
  "nt_orders",
  "nt_executions",
  "nt_instrument",
  "nt_bars",
  "nt_strategies",
  "nt_history_status",
  "nt_data_coverage",
  "nt_risk",
  "nt_charts",
  "nt_chart_screenshot",
  "nt_connections",
  "nt_templates",
  "nt_backtest_status",
  "nt_backtest_queue",
];
const DESTRUCTIVE = [
  "nt_confirm_order",
  "nt_compile",
  "nt_cancel_orders",
  "nt_flatten",
  "nt_change_order",
  "nt_strategy_start",
  "nt_strategy_stop",
  "nt_history_reload",
  "nt_backtest_cancel",
  "nt_install",
];

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(here, "index.js")],
  // Pointed at a path that does not exist so the bridge cannot be reached even
  // if NinjaTrader happens to be running. This test is about the MCP surface;
  // whether the platform answers is a different question.
  env: { ...process.env, HUNTER_MCP_CONFIG: join(here, "no-such-config.json") } as Record<string, string>,
});

const client = new Client({ name: "nt-mcp-test", version: "1.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();

assert("server starts and lists tools", tools.length === 38, `${tools.length} tools`);

for (const name of [...READ_ONLY, ...DESTRUCTIVE, "nt_prepare_order"].sort()) {
  assert(`advertises ${name}`, names.includes(name));
}

for (const name of READ_ONLY) {
  const tool = tools.find((t) => t.name === name);
  assert(`${name} is marked read-only`, tool?.annotations?.readOnlyHint === true);
}

for (const name of DESTRUCTIVE) {
  const tool = tools.find((t) => t.name === name);
  assert(`${name} is marked destructive`, tool?.annotations?.destructiveHint === true);
  assert(`${name} is not marked read-only`, tool?.annotations?.readOnlyHint !== true);
}

// Preparing an order must not be marked destructive: it sends nothing, and a
// client that hides non-destructive calls behind a prompt would make the
// two-phase gate pointless by training the person to click through both.
const prepare = tools.find((t) => t.name === "nt_prepare_order");
assert(
  "nt_prepare_order accepts atmTemplate",
  Object.keys((prepare?.inputSchema as { properties?: object })?.properties ?? {}).includes("atmTemplate"),
);
assert("nt_prepare_order is not marked destructive", prepare?.annotations?.destructiveHint === false);

// Every tool that can move money has to say so in words as well as annotations,
// since annotations are advisory and a model reads the description.
for (const name of ["nt_confirm_order", "nt_flatten"]) {
  const tool = tools.find((t) => t.name === name);
  assert(`${name} description warns it is real`, /REAL ORDER/i.test(tool?.description ?? ""));
}

// Strategy control has to say in words that it is simulation-only.
for (const name of ["nt_strategy_start", "nt_strategy_stop"]) {
  const tool = tools.find((t) => t.name === name);
  assert(`${name} says simulation only`, /SIMULATION ACCOUNTS ONLY/.test(tool?.title ?? ""));
}

// An unreachable bridge is a tool error with an explanation, not a dead server.
const health = await client.callTool({ name: "nt_health", arguments: {} });
const text = Array.isArray(health.content) && health.content[0]?.type === "text" ? health.content[0].text : "";
assert("nt_health fails readably with no config", health.isError === true);
assert(
  "the failure says what to do about it",
  /HunterMcpBridge/.test(text) && /config/i.test(text),
  text.split("\n")[0]?.slice(0, 70) ?? "",
);

// The confirm gate must reject a token this session never issued, before any
// request reaches NinjaTrader.
const badConfirm = await client.callTool({
  name: "nt_confirm_order",
  arguments: { confirmToken: "made-up", acknowledgedSummary: "Buy 1 ES" },
});
assert("nt_confirm_order rejects an unissued token", badConfirm.isError === true);

await client.close();

// Backtests are files on disk, so the whole path can be tested without NinjaTrader.
const scratch = mkdtempSync(join(tmpdir(), "nt-mcp-backtest-"));
const config = join(scratch, "HunterMcp", "config.json");
const root = join(scratch, "HunterSARunner");
let missing = "";
try { runnerRoot(config); } catch (e) { missing = (e as Error).message; }
assert("a missing HunterSARunner says so", /HunterSARunner is not installed/.test(missing));
for (const dir of ["requests", "responses"]) mkdirSync(join(root, dir), { recursive: true });
const one = {
  strategy: "HuntersAlgos.X_NT", template: "T", instrument: "GC 12-26", barsValue: 20,
  from: "2026-05-01", to: "2026-10-30", tradingHours: "CME US Index Futures ETH",
};
const queued = queueBacktests(runnerRoot(config), [one, { ...one, output: "C:\\out\\a.csv" }]);
assert("two backtests give two request files", readdirSync(join(root, "requests")).length === 2);
const first = queued[0]!;
const file = join(root, "requests", `${first.id}.request.json`);
const sent = JSON.parse(readFileSync(file, "utf8"));
assert("the request carries what HunterSARunner needs",
  sent.id === first.id && sent.mode === "run" && sent.runs === 2 && sent.barsValue === 20 && sent.output === first.output);
assert("a given output path is kept", queued[1]?.output === "C:\\out\\a.csv");
assert("waiting is queued", backtestStatus(root, first.id).state === "queued");
renameSync(file, join(root, "responses", `${first.id}.request.json`));
assert("picked up is running", backtestStatus(root, first.id).state === "running");
writeFileSync(join(root, "responses", `${first.id}.response.json`), JSON.stringify({
  status: "ok", message: "", output: first.output,
  runs: [{ summary: { trades: 0, netProfit: 0 } }, { summary: { trades: 7, netProfit: 12.5, maxDrawdown: -3 } }],
}));
const done = backtestStatus(root, first.id);
assert("a result is read from the second run", done.state === "ok" && done.trades === 7 && done.netProfit === 12.5);
assert("an id nobody queued is unknown", backtestStatus(root, "nope").state === "unknown");
assert("a result without its CSV says so and takes gross from the request",
  done.profitFactor === null && done.gross === true && done.last6Months === null && /not computed/.test(done.resultNote ?? ""));
// The runner's own CSV layout: dd/MM/yyyy times, $ money, a trailing comma.
const csvHead = "Trade number,Instrument,Account,Strategy,Market pos.,Qty,Entry price,Exit price,Entry time,Exit time,Entry name,Exit name,Profit,Cum. net profit,Commission,Clearing Fee,Exchange Fee,IP Fee,NFA Fee,MAE,MFE,ETD,Bars,";
const csvRow = (n: number, exit: string, profit: string, commission = "$0.00") =>
  `${n},GC 12-26,Backtest,X_NT,Long,1,1,2,${exit},${exit},"L, a",Stop,${profit},$0.00,${commission},$0.00,$0.00,$0.00,$0.00,$0.00,$0.00,$0.00,3,`;
const csvPath = join(scratch, "trades.csv");
const writeCsv = (commission?: string) => writeFileSync(csvPath, [csvHead,
  csvRow(1, "30/04/2026 10:00:00", "$900.00", commission),      // the day before the six months start
  csvRow(2, "01/05/2026 10:00:00", "$1000.00", commission),
  csvRow(3, "07/08/2026 10:00:00", "-$400.00", commission),     // 7 August, not 8 July
  csvRow(4, "30/10/2026 16:00:00", "$150.50", commission),
].join("\r\n") + "\r\n");
writeCsv();
const answerFile = join(root, "responses", `${first.id}.response.json`);
const withCsv = (includeCommission?: boolean) => {
  writeFileSync(join(root, "responses", `${first.id}.request.json`), JSON.stringify({ ...one, id: first.id, includeCommission }));
  writeFileSync(answerFile, JSON.stringify({
    status: "ok", output: csvPath,
    runs: [{ summary: { trades: 4, netProfit: 1650.5, maxDrawdown: -400, winners: 3, losers: 1, profitFactor: 5.1263 } }],
  }));
  return backtestStatus(root, first.id);
};
const rich = withCsv();
assert("a result carries profit factor and win rate", rich.profitFactor === 5.1263 && rich.winRate === 75);
assert("the last six months end at the test's last day",
  JSON.stringify(rich.last6Months) === '{"from":"2026-04-30","to":"2026-10-30","trades":4,"netProfit":1650.5,"maxDrawdown":-400}',
  JSON.stringify(rich.last6Months));
assert("only trades inside the six months count",
  JSON.stringify(lastSixMonths(readTrades(csvPath), "2026-10-31")) === '{"from":"2026-04-30","to":"2026-10-31","trades":4,"netProfit":1650.5,"maxDrawdown":-400}'
  && JSON.stringify(lastSixMonths(readTrades(csvPath), "2026-11-01")) === '{"from":"2026-05-01","to":"2026-11-01","trades":3,"netProfit":750.5,"maxDrawdown":-400}');
assert("no commission in the CSV is gross", rich.gross === true && rich.resultNote === undefined);
assert("commission asked for but charged at $0 is still gross", withCsv(true).gross === true);
writeCsv("$4.12");
assert("commission in the CSV is not gross", withCsv(true).gross === false);
writeFileSync(answerFile, JSON.stringify({ status: "refused_stop_flag", message: "STOP" }));
assert("a refused run has no result fields", backtestStatus(root, first.id).gross === undefined);
// The queue and cancel, on the same files. first is answered; queue three more and let the runner take one.
const more = queueBacktests(root, [one, one, one]).map(q => q.id);
renameSync(join(root, "requests", `${more[0]}.request.json`), join(root, "responses", `${more[0]}.request.json`));
const second = queued[1]!.id;
let line = backtestQueue(root);
assert("the queue lists what is running and what waits",
  !line.stopped && line.running.map(q => q.id).join() === more[0] && line.queued.map(q => q.id).sort().join() === [second, more[1], more[2]].sort().join()
  && line.queued[0]?.strategy === "HuntersAlgos.X_NT");
const calls = cancelBacktests(root, [more[1]!, more[0]!, first.id, "nope"]);
assert("a waiting backtest is cancelled", calls[0]?.cancelled === true && backtestStatus(root, more[1]!).state === "cancelled"
  && !readdirSync(join(root, "requests")).includes(`${more[1]}.request.json`));
assert("a running backtest is not, and says why", calls[1]?.cancelled === false && calls[1]?.state === "running" && /cannot abort/.test(calls[1]?.note ?? ""));
assert("a finished or unknown one is left alone", calls[2]?.cancelled === false && calls[3]?.state === "unknown");
line = backtestQueue(root);
assert("the cancelled one has left the queue", line.queued.map(q => q.id).sort().join() === [second, more[2]].sort().join() && line.running.length === 1);
writeFileSync(join(root, "STOP"), "");
assert("the queue can be read while stopped", backtestQueue(runnerRoot(config, true)).stopped === true);
let stopped = "";
try { runnerRoot(config); } catch (e) { stopped = (e as Error).message; }
assert("the STOP file refuses backtests", /stopped/.test(stopped));
rmSync(scratch, { recursive: true, force: true });

const restricted = new Client({ name: "nt-mcp-codex-test", version: "1.0.0" });
await restricted.connect(new StdioClientTransport({
  command: process.execPath,
  args: [join(here, "index.js"), "--codex"],
  env: { HUNTER_MCP_CONFIG: join(here, "no-such-config.json") },
}));
const safe = (await restricted.listTools()).tools;
const expected = [...READ_ONLY.filter(n => n !== "nt_chart_screenshot" && !n.startsWith("nt_backtest")), "nt_compile"].sort();
assert("Codex exposes exactly the restricted set", safe.map(t => t.name).sort().join() === expected.join());
assert("Codex exposes no other writes", safe.filter(t => !t.annotations?.readOnlyHint).map(t => t.name).join() === "nt_compile");
await restricted.close();

// What changes NinjaTrader, an account, a chart or a file. None of it may appear in either restricted profile.
const MUTATING = [...DESTRUCTIVE, "nt_prepare_order", "nt_export_minutes", "nt_export_ticks", "nt_chart_restore",
  "nt_chart_add_indicator", "nt_chart_remove_indicator", "nt_backtest"];
assert("every tool is listed as read-only or mutating", names.join() === [...READ_ONLY, ...MUTATING].sort().join());
assert("Codex exposes no mutating tool but its guarded compile",
  safe.filter(t => MUTATING.includes(t.name)).map(t => t.name).join() === "nt_compile");
const profileTools = async (...flags: string[]) => {
  const c = new Client({ name: "nt-mcp-profile-test", version: "1.0.0" });
  await c.connect(new StdioClientTransport({
    command: process.execPath,
    args: [join(here, "index.js"), ...flags],
    env: { HUNTER_MCP_CONFIG: join(here, "no-such-config.json") },
  }));
  const listed = (await c.listTools()).tools;
  await c.close();
  return listed;
};
const readOnly = await profileTools("--readonly");
assert("--readonly exposes exactly the read-only tools", readOnly.map(t => t.name).sort().join() === [...READ_ONLY].sort().join(),
  `${readOnly.length} tools`);
assert("--readonly exposes no mutating tool", !readOnly.some(t => MUTATING.includes(t.name) || t.annotations?.readOnlyHint !== true));
const both = await profileTools("--codex", "--readonly");
assert("--codex --readonly is the Codex set without compile",
  both.map(t => t.name).sort().join() === expected.filter(n => n !== "nt_compile").join());

const timeline = { state: "succeeded", startedUtc: "2026-12-17T19:17:30Z", finishedUtc: "2026-12-17T19:17:46Z" };
assert("reload during compile", reloaded({ ...timeline, bridgeStartedUtc: "2026-12-17T19:17:44Z" }));
assert("reload after compile", reloaded({ ...timeline, bridgeStartedUtc: "2026-12-17T19:17:48Z" }));
assert("ignore stale restart", !reloaded({ ...timeline, bridgeStartedUtc: "2026-12-17T19:16:59Z" }));
assert("require success", !reloaded({ ...timeline, state: "failed", bridgeStartedUtc: "2026-12-17T19:17:48Z" }));

// Never send a real compile in tests.
const fixtures: Record<string, unknown> = {
  "/strategies": [{ isEnabled: false, position: "Flat 0" }],
  "/positions": [],
  "/orders": ["Filled", "Cancelled", "Rejected"].map(state => ({state})),
  "/ninjascript/compile": { state: "none" },
};
let posts = 0;
const mock = new Bridge({ port: 1, token: "test", path: "test" });
mock.request = async <T>(method: string, path: string): Promise<T> => {
  if (method !== "GET") { posts++; throw new Error("Unexpected write"); }
  return fixtures[path] as T;
};
assert("ignore terminal orders and flat positions", (await preflight(mock)).canCompile);
for (const [name, route, data] of [
  ["active strategy", "/strategies", [{isEnabled: true, position: ""}]],
  ["missing strategy state", "/strategies", [{}]],
  ["position", "/positions", [{quantity: 1}]],
  ["working order", "/orders", [{state: "Working"}]],
  ["unknown order", "/orders", [{state: "Unknown"}]],
  ["pending compile", "/ninjascript/compile", {state: "running"}],
] as const) {
  const saved = fixtures[route];
  fixtures[route] = data;
  let blocked = false;
  try { await compile(mock, true); } catch (e) { blocked = /refused/i.test(String(e)); }
  assert("no POST for " + name, blocked && posts === 0);
  fixtures[route] = saved;
}

// Cancel-all must not strip the stop from an open position.
const cancelled: unknown[] = [];
const book = new Bridge({ port: 1, token: "test", path: "test" });
let held: unknown = [{ instrument: "NQ 03-27", marketPosition: "Long", quantity: 2 }];
book.request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  if (method === "GET" && path === "/positions?account=Sim101") return held as T;
  if (method === "POST" && path === "/order/cancel") { cancelled.push(body); return { cancelled: 1 } as T; }
  throw new Error("Unexpected request " + method + " " + path);
};
let refusal = "";
try { await cancelOrders(book, { account: "Sim101" }); } catch (e) { refusal = (e as Error).message; }
assert("cancel-all is refused with an open position",
  cancelled.length === 0 && /open position/.test(refusal) && /allowWithOpenPosition/.test(refusal) && /Long 2 NQ 03-27/.test(refusal));
await cancelOrders(book, { account: "Sim101", orderId: "abc" });
assert("one order can still be cancelled with an open position", JSON.stringify(cancelled) === '[{"account":"Sim101","orderId":"abc"}]');
await cancelOrders(book, { account: "Sim101", allowWithOpenPosition: true });
assert("the flag allows cancel-all and is not sent on", JSON.stringify(cancelled[1]) === '{"account":"Sim101"}');
held = [{ instrument: "NQ 03-27", marketPosition: "Flat", quantity: 0 }];
await cancelOrders(book, { account: "Sim101" });
assert("cancel-all goes through when flat", cancelled.length === 3);
held = { error: "x" };
let unknownState = false;
try { await cancelOrders(book, { account: "Sim101" }); } catch { unknownState = true; }
assert("cancel-all is refused when positions cannot be read", unknownState && cancelled.length === 3);

// One format per concept, whichever the caller typed.
assert("dates come out dashed", dashedDate("20261223") === "2026-12-23" && dashedDate("2026-12-23") === "2026-12-23");
assert("dates come out compact", compactStamp("2026-12-23") === "20261223" && compactStamp("20261223") === "20261223");
assert("a time of day survives", compactStamp("2026-12-23T09:30:00") === "20261223093000" && compactStamp("20261223093000") === "20261223093000");
assert("a stamp sorts against the bridge's", isoStamp("20261223") === "2026-12-23T00:00:00" && isoStamp("2026-12-23 09:30:00") === "2026-12-23T09:30:00");
let badDate = 0;
for (const text of ["2026-13-01", "2026-02-30", "23/12/2026", "tomorrow"]) try { dashedDate(text); } catch { badDate++; }
assert("a date that is not one is refused", badDate === 4);
assert("the day after rolls the year", nextDay("2026-12-31") === "2027-01-01");
assert("strategy names reach one form",
  ["X_NT", "HuntersAlgos.X_NT", ".HuntersAlgos.X_NT", "NinjaTrader.NinjaScript.Strategies.HuntersAlgos.X_NT", " X_NT "]
    .every(n => strategyName(n) === "HuntersAlgos.X_NT"));
assert("a root strategy keeps its dot", strategyName(".Root") === ".Root" && strategyName("Other.Folder.X") === "Other.Folder.X");
const startTool = tools.find((t) => t.name === "nt_strategy_start");
const startProps = Object.keys((startTool?.inputSchema as { properties?: object })?.properties ?? {});
assert("nt_strategy_start takes barsValue and still barsMinutes", startProps.includes("barsValue") && startProps.includes("barsMinutes"));

// List filters run here, on the full list the bridge returns.
const orderRows = [
  { id: "1", state: "Filled", time: "2026-12-22T10:00:00" },
  { id: "2", state: "Working", time: "2026-12-23T09:31:00" },
  { id: "3", state: "Accepted", time: "2026-12-23T09:32:00" },
  { id: "4", state: "Cancelled", time: "2026-12-23T09:40:00" },
];
const ids = (rows: { id: string }[]) => rows.map(r => r.id).join();
assert("orders with no filter are untouched", filterOrders(orderRows) === orderRows);
assert("orders by state", ids(filterOrders(orderRows, "working")) === "2,3" && ids(filterOrders(orderRows, "filled")) === "1");
assert("orders since a day, newest first", ids(filterOrders(orderRows, undefined, "20261223")) === "4,3,2");
assert("orders limit keeps the newest", ids(filterOrders(orderRows, undefined, undefined, 2)) === "4,3");
const fills = [
  { id: "a", instrument: "NQ 03-27", time: "2026-12-22T10:00:00" },
  { id: "b", instrument: "ES 03-27", time: "2026-12-23T10:00:00" },
  { id: "c", instrument: "NQ 03-27", time: "2026-12-23T11:00:00" },
  { id: "d", instrument: "MNQ 03-27", time: "2026-12-23T12:00:00" },
];
assert("fills by contract", ids(filterExecutions(fills, undefined, "nq 03-27")) === "c,a");
assert("fills by symbol do not catch MNQ", ids(filterExecutions(fills, undefined, "NQ")) === "c,a");
assert("fills since a time, limited", ids(filterExecutions(fills, "2026-12-23T10:00:00", undefined, 2)) === "d,c");

// Data coverage, on lines shaped like the bridge's /minutes. 21 Dec 2026 is a Monday.
const bar = (stamp: string, o = 100, h = 101, l = 99, c = 100, v = 10) => `${stamp};${o};${h};${l};${c};${v}`;
const fullDay = (day: string) => Array.from({ length: 20 }, (_, i) => bar(`${day} 09${String(i + 10).padStart(2, "0")}00`));
const minuteLines = [
  ...fullDay("20261221"),
  // Tuesday the 22nd is missing altogether.
  ...fullDay("20261223").slice(0, 5),                          // Wednesday: thin
  bar("20261223 120000"),                                      // and a 106-minute hole before this bar
  ...fullDay("20261224"),
  bar("20261224 092500"),                                      // out of order
  bar("20261224 100000", 100, 99, 101),                        // high below low
  ...Array.from({ length: 6 }, (_, i) => bar(`20261224 11${String(i).padStart(2, "0")}00`, 100, 100, 100, 100, 7)), // stuck feed
  ...fullDay("20261228"),                                      // Monday after a weekend: not a gap
  "garbage",
];
const cover = analyseMinutes(minuteLines, "2026-12-21", "20261228");
assert("coverage counts bars and days", cover.bars === 74 && cover.daysWithBars === 4 && cover.firstBar === "2026-12-21T09:10:00");
assert("coverage lists weekdays with no bars", cover.missingDays.join() === "2026-12-22,2026-12-25", cover.missingDays.join());
assert("coverage lists thin days", cover.thinDays.length === 1 && cover.thinDays[0]?.day === "2026-12-23" && cover.thinDays[0]?.bars === 6);
assert("coverage finds the hole inside a day but not the weekend",
  cover.gaps.list.some(g => g.after === "2026-12-23T09:14:00" && g.minutes === 166) && !cover.gaps.list.some(g => g.before.startsWith("2026-12-28")),
  JSON.stringify(cover.gaps.list));
assert("coverage finds an out-of-order stamp", cover.outOfOrder.count === 1 && cover.outOfOrder.list[0]?.time === "2026-12-24T09:25:00");
assert("coverage finds bad bars", cover.badBars.count === 2 && cover.badBars.list.map(b => b.problem).sort().join() === "high or low does not contain the bar,unreadable line");
assert("coverage finds a stuck feed", cover.flatWithVolume.count === 6 && cover.flatWithVolume.runsOfFiveOrMore[0]?.bars === 6);
assert("clean data reports nothing", (() => {
  const clean = analyseMinutes(fullDay("20261221"), "2026-12-21", "2026-12-21");
  return clean.missingDays.length + clean.thinDays.length + clean.gaps.count + clean.outOfOrder.count + clean.badBars.count + clean.flatWithVolume.count === 0;
})());

// Coverage and the reload check only ever GET /minutes, a day range at a time.
const asked: string[] = [];
let stored = fullDay("20261221").join("\n") + "\n";
const store = new Bridge({ port: 1, token: "test", path: join(tmpdir(), "nt-mcp-none", "HunterMcp", "config.json") });
let reload: Record<string, unknown> = { state: "failed", instrument: "NQ 03-27", from: "2026-12-21", to: "2026-12-21" };
store.request = async <T>(method: string, path: string): Promise<T> => {
  if (method === "GET" && path === "/history/status") return reload as T;
  if (method === "GET" && path === "/health") return { protocolVersion: "1.0" } as T;
  throw new Error("Unexpected request " + method + " " + path);
};
store.requestText = async (path: string) => { asked.push(path); return stored; };
const paged = await fetchMinutes(store, "NQ 03-27", "2026-01-01", "20260601");
assert("a long range is paged under the bridge's cap, last day included",
  asked.join() === "/minutes?instrument=NQ%2003-27&from=20260101&to=20260411,/minutes?instrument=NQ%2003-27&from=20260411&to=20260602" && paged.length === 40,
  asked.join());
let tooLong = false;
try { await fetchMinutes(store, "NQ 03-27", "2025-01-01", "2026-06-01"); } catch { tooLong = true; }
assert("a range over 370 days is refused", tooLong);
const plain = await historyStatus(store) as { state: string; note?: string };
assert("a failed reload without an error is flagged as unconfirmed", plain.state === "failed" && /verify: true/.test(plain.note ?? ""));
const checked = await historyStatus(store, true) as { state: string; bridgeState?: string; verified?: { bars: number } };
assert("a failed reload whose bars are there is reported done", checked.state === "done" && checked.bridgeState === "failed" && checked.verified?.bars === 20);
stored = "";
assert("a failed reload with no bars stays failed", (await historyStatus(store, true) as { state: string }).state === "failed");
reload = { ...reload, error: "TimeoutException: x" };
assert("a failed reload with an error is passed through", await historyStatus(store, true) === reload);
reload = { state: "done" };
assert("a finished reload is passed through", await historyStatus(store, true) === reload);

// The clock: the bridge's own word if it ever gives one, else the runner's last record, else unknown.
const zoneTree = mkdtempSync(join(tmpdir(), "nt-mcp-zone-"));
const zoned = new Bridge({ port: 1, token: "test", path: join(zoneTree, "HunterMcp", "config.json") });
let healthReply: Record<string, unknown> = { protocolVersion: "1.0" };
zoned.request = async <T>(): Promise<T> => healthReply as T;
const noZone = await clock(zoned);
assert("no evidence of a zone is 'unknown' with a note", noZone.timeZone === "unknown" && /Tools > Options/.test(noZone.timeZoneNote));
const zoneDir = join(zoneTree, "HunterSARunner", "responses");
mkdirSync(zoneDir, { recursive: true });
writeFileSync(join(zoneDir, "a.response.json"), JSON.stringify({ startedUtc: "2026-12-22T20:13:08Z", env: { timeZone: "Eastern Standard Time" } }));
writeFileSync(join(zoneDir, "b.response.json"), JSON.stringify({ status: "cancelled" }));
assert("the runner's record is skipped when it has no zone", runnerTimeZone(zoneDir)?.timeZone === "Eastern Standard Time");
const seenZone = await clock(zoned);
assert("the zone comes from the runner's last record, dated", seenZone.timeZone === "Eastern Standard Time" && /2026-12-22T20:13:08Z/.test(seenZone.timeZoneNote));
healthReply = { protocolVersion: "1.0", timeZone: "GMT Standard Time" };
assert("a zone from the bridge wins", (await clock(zoned)).timeZone === "GMT Standard Time");
rmSync(zoneTree, { recursive: true, force: true });

// NinjaTrader's PDB holds the SHA-1 of each source with a UTF-8 BOM in front, whether or not the file on disk has one.
const tree = mkdtempSync(join(tmpdir(), "nt-mcp-verify-"));
const custom = join(realpathSync(tree), "bin", "Custom");
mkdirSync(join(custom, "AddOns"), { recursive: true });
const code = Buffer.from("class X { }\r\n");
const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const debugId = Buffer.from("0123456789abcdef");
writeFileSync(join(custom, "NinjaTrader.Custom.dll"), Buffer.concat([Buffer.from("RSDS"), debugId, Buffer.from("get_Size\0")]));
writeFileSync(join(custom, "NinjaTrader.Custom.pdb"), Buffer.concat([debugId, Buffer.from(join(custom, "AddOns", "X.cs")),
  createHash("sha1").update(Buffer.concat([bom, code])).digest()]));
for (const [name, bytes, match] of [["without a BOM", code, true], ["with a BOM", Buffer.concat([bom, code]), true],
  ["changed since the build", Buffer.from("class X { int y; }\r\n"), false]] as const) {
  writeFileSync(join(custom, "AddOns", "X.cs"), bytes);
  assert(`build check, source ${name}`, verifyBuild(join(tree, "HunterMcp", "config.json"), "AddOns/X.cs", ["Size"]).matched === match);
}

// nt_install on the same scratch tree: copy, compile, verify, and who was already running the class.
writeFileSync(join(custom, "AddOns", "X.cs"), "old");
const incoming = join(tree, "X.cs");
writeFileSync(incoming, code);
const siteState: Record<string, unknown> = {
  "/strategies": [
    { id: "s1", type: "NinjaTrader.NinjaScript.AddOns.X", isEnabled: false, position: "Flat 0", account: "Sim101" },
    { id: "s2", type: "NinjaTrader.NinjaScript.Strategies.Other", isEnabled: false, position: "Flat 0" },
  ],
  "/positions": [], "/orders": [],
  "/charts": [{ id: "c1", title: "NQ", indicators: [{ name: "X(1)", type: "X" }, { name: "EMA", type: "EMA" }] }, { id: "c2", indicators: [] }],
  "/ninjascript/compile": { state: "none" },
};
let compiles = 0;
const site = new Bridge({ port: 1, token: "test", path: join(tree, "HunterMcp", "config.json") });
site.request = async <T>(method: string, path: string): Promise<T> => {
  if (method === "POST" && path === "/ninjascript/compile") {
    compiles++;
    siteState[path] = { id: "b1", state: "succeeded", startedUtc: "2026-12-23T10:00:00Z", bridgeStartedUtc: "2026-12-23T10:00:05Z" };
    return { id: "b1" } as T;
  }
  if (method !== "GET" || !(path in siteState)) throw new Error("Unexpected request " + method + " " + path);
  return siteState[path] as T;
};
const refusedInstall = async (args: Parameters<typeof install>[1]) => {
  try { await install(site, args); return ""; } catch (e) { return (e as Error).message; }
};
assert("install refuses a path outside the script tree",
  /relative NinjaScript source path/.test(await refusedInstall({ file: incoming, target: "../X.cs" }))
  && /relative NinjaScript source path/.test(await refusedInstall({ file: incoming, target: "bin/X.cs" })));
assert("install refuses a file that is not an absolute .cs path",
  /absolute path/.test(await refusedInstall({ file: "X.cs", target: "AddOns/X.cs" }))
  && /absolute path/.test(await refusedInstall({ file: join(custom, "NinjaTrader.Custom.dll"), target: "AddOns/X.cs" })));
assert("install refuses a folder that does not exist", (await refusedInstall({ file: incoming, target: "Strategies/X.cs" })) !== "");
siteState["/positions"] = [{ quantity: 1 }];
assert("install refuses with an open position and copies nothing",
  /Install refused, nothing copied: Open positions/.test(await refusedInstall({ file: incoming, target: "AddOns/X.cs" }))
  && readFileSync(join(custom, "AddOns", "X.cs"), "utf8") === "old" && compiles === 0);
siteState["/positions"] = [];
const installed = await install(site, { file: incoming, target: "AddOns/X.cs", properties: ["Size"] });
assert("install copies, compiles once and verifies the build",
  installed.installed && installed.copied && compiles === 1 && installed.build.matched
  && readFileSync(join(custom, "AddOns", "X.cs")).equals(code) && installed.previousSha256 === createHash("sha256").update("old").digest("hex"));
assert("install lists what was already running the class",
  installed.reloadNeeded.strategies.map(s => s.id).join() === "s1"
  && installed.reloadNeeded.charts.length === 1 && installed.reloadNeeded.charts[0]?.id === "c1" && installed.reloadNeeded.charts[0]?.indicators.join() === "X(1)");
const again = await install(site, { file: incoming, target: "AddOns/X.cs", properties: ["Missing"] });
assert("an identical file is not copied again, and a missing property is not installed", !again.copied && !again.installed && compiles === 2);
rmSync(tree, { recursive: true, force: true });

console.log("");
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;

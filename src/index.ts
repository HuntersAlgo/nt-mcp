#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Bridge, loadConfig } from "./bridge.js";
import { backtestQueue, backtestStatus, cancelBacktests, queueBacktests, runnerRoot } from "./backtest.js";
import { compactStamp, dashedDate, DAY_PATTERN, STAMP_PATTERN, strategyName } from "./format.js";
import { clock, dataCoverage, historyStatus, queryString } from "./coverage.js";
import { install } from "./install.js";
import { cancelOrders, filterExecutions, filterOrders } from "./orders.js";
import { compile, compilePath, preflight, reloaded, verifyBuild, type CompileResult } from "./compile.js";

const codexProfile = process.argv.includes("--codex");
/** Only tools that change nothing in NinjaTrader and write no file. Combines with --codex. */
const readonlyProfile = process.argv.includes("--readonly");
/** Tools that mutate are registered only when neither restricted profile is on. */
const full = !codexProfile && !readonlyProfile;

/**
 * Resolved on first use, not at startup. If the config is missing — NinjaTrader
 * has not run the AddOn yet — starting anyway means the person sees "the bridge
 * has no config, compile HunterMcpBridge and restart NinjaTrader" as a tool
 * result. Throwing here instead would show them a server that failed to launch,
 * with the reason buried in a log.
 */
let resolved: Bridge | null = null;
function bridgeOrThrow(): Bridge {
  if (resolved === null) resolved = new Bridge(loadConfig());
  return resolved;
}

const server = new McpServer({
  name: "huntersalgo-nt-mcp",
  version: "1.8.0",
});

/**
 * Summaries handed back by nt_prepare_order, kept so nt_confirm_order can insist
 * the caller quote the one it was given. The AddOn already refuses to submit
 * without a valid token; this adds that the confirming call must actually have
 * read what it is confirming, which a token alone does not prove.
 */
const preparedSummaries = new Map<string, string>();

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function failure(error: unknown) {
  return {
    content: [{ type: "text" as const, text: (error as Error).message }],
    isError: true,
  };
}

/** Every tool goes through here so the protocol check cannot be skipped. */
async function call<T>(work: (bridge: Bridge) => Promise<T>) {
  try {
    const bridge = bridgeOrThrow();
    await bridge.ensureCompatible();
    return json(await work(bridge));
  } catch (error) {
    return failure(error);
  }
}

// ── Reading ──────────────────────────────────────────────────────────────────

server.registerTool(
  "nt_health",
  {
    title: "NinjaTrader status",
    description:
      "Whether the NinjaTrader bridge is reachable, which accounts exist, and what the trading gates are set to. " +
      "Call this first when anything else fails.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () =>
    call(async (bridge) => ({
      ...(await bridge.ensureCompatible()),
      configPath: bridge.configPath,
    })),
);

server.registerTool(
  "nt_accounts",
  {
    title: "List accounts",
    description:
      "Every NinjaTrader account with its net liquidation value, cash, realised and unrealised P/L, buying power, " +
      "and whether it is a simulation account.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => call((bridge) => bridge.request("GET", "/accounts")),
);

server.registerTool(
  "nt_positions",
  {
    title: "Open positions",
    description: "Open positions, with instrument, direction, quantity and average price.",
    inputSchema: {
      account: z.string().optional().describe("Account name. Omit for every account."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ account }) =>
    call((bridge) => bridge.request("GET", `/positions${account ? `?account=${encodeURIComponent(account)}` : ""}`)),
);

server.registerTool(
  "nt_orders",
  {
    title: "Orders",
    description:
      "Orders known to the account, including filled and cancelled ones, with state and prices. " +
      "Narrow it with state, since and limit; with since or limit the newest come first.",
    inputSchema: {
      account: z.string().optional().describe("Account name. Omit for every account."),
      state: z
        .string()
        .optional()
        .describe("Only this order state, e.g. Working, Accepted, Filled, Cancelled. 'working' means every order not filled, cancelled or rejected."),
      since: z.string().regex(STAMP_PATTERN).optional().describe("Only orders at or after this, yyyy-MM-dd or yyyy-MM-ddTHH:mm:ss, NinjaTrader local time."),
      limit: z.number().int().min(1).max(500).optional().describe("At most this many, newest first. Default all."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ account, state, since, limit }) =>
    call(async (bridge) =>
      filterOrders(
        await bridge.request<{ time?: string; state?: string }[]>(
          "GET", `/orders${account ? `?account=${encodeURIComponent(account)}` : ""}`),
        state, since, limit,
      )),
);

server.registerTool(
  "nt_executions",
  {
    title: "Recent fills",
    description: "Recent executions, most recent first, with price, quantity, time and commission.",
    inputSchema: {
      account: z.string().optional().describe("Account name. Omit for every account."),
      limit: z.number().int().min(1).max(500).optional().describe("How many, newest first. Default 50."),
      since: z.string().regex(STAMP_PATTERN).optional().describe("Only fills at or after this, yyyy-MM-dd or yyyy-MM-ddTHH:mm:ss, NinjaTrader local time."),
      instrument: z.string().optional().describe("Only this instrument: a contract ('NQ 03-27') or every contract of a symbol ('NQ')."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ account, limit, since, instrument }) => {
    const query = new URLSearchParams();
    if (account) query.set("account", account);
    // The bridge cuts to its limit per account before anything here can filter, so a filtered call asks for them all.
    const filtered = Boolean(since || instrument);
    if (filtered) query.set("limit", "1000000");
    else if (limit) query.set("limit", String(limit));
    return call(async (bridge) => {
      const rows = await bridge.request<{ time?: string; instrument?: string }[]>("GET", `/executions?${queryString(query)}`);
      return filtered ? filterExecutions(rows, since, instrument, limit ?? 50) : rows;
    });
  },
);

server.registerTool(
  "nt_instrument",
  {
    title: "Instrument details",
    description:
      "Tick size, point value, tick value, currency, expiry and current bid/ask/last for an instrument. " +
      "Prices are 0 unless something on the machine is subscribed to it; hasSeenMarketData says which.",
    inputSchema: {
      name: z.string().describe("Instrument name, e.g. 'ES 09-26', 'NQ 12-26', 'EURUSD'."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ name }) => call((bridge) => bridge.request("GET", `/instrument?name=${encodeURIComponent(name)}`)),
);

server.registerTool(
  "nt_bars",
  {
    title: "Historical bars",
    description:
      "Historical OHLCV bars from NinjaTrader's own data. Can take up to 30 seconds if the data has to be " +
"downloaded rather than read from the local repository. timeZone is the zone the bar stamps are in, " +
      "or 'unknown' with a note saying why; check it before relying on a time of day.",
    inputSchema: {
      instrument: z.string().describe("Instrument name, e.g. 'ES 09-26'."),
      count: z.number().int().min(1).max(5000).optional().describe("Number of bars back. Default 200."),
      periodType: z
        .enum(["minute", "day", "tick", "second", "volume"])
        .optional()
        .describe("Bar type. Default minute."),
      periodValue: z.number().int().min(1).optional().describe("Bars per period, e.g. 5 for 5-minute. Default 1."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ instrument, count, periodType, periodValue }) => {
    const query = new URLSearchParams({ instrument });
    if (count) query.set("count", String(count));
    if (periodType) query.set("periodType", periodType);
    if (periodValue) query.set("periodValue", String(periodValue));
    return call(async (bridge) => ({
      ...(await bridge.request<Record<string, unknown>>("GET", `/bars?${queryString(query)}`)),
      ...(await clock(bridge)),
    }));
  },
);

server.registerTool(
  "nt_risk",
  {
    title: "Risk guard state",
    description:
      "The AddOn's risk guard: daily loss limit, position cap, ATM templates entries may use, entry window, " +
      "flatten time, and for each allowed account its session P&L, loss room left and whether it is locked. " +
      "The AddOn enforces all of this itself; nothing here can change it. Check it before proposing an entry.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => call((bridge) => bridge.request("GET", "/risk")),
);

server.registerTool(
  "nt_charts",
  {
    title: "Open charts",
    description:
      "Every open chart window: id, instrument, bar period, visible time range and EMAs on it. " +
      "Use an id with nt_chart_screenshot.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => call((bridge) => bridge.request("GET", "/charts")),
);

if (!codexProfile) server.registerTool(
  "nt_chart_screenshot",
  {
    title: "Chart screenshot",
    description:
      "A PNG of the selected tab of one open chart window, exactly as it is on screen, plus its metadata. " +
      "The window must be open and not minimised.",
    inputSchema: {
      id: z.string().describe("Chart id from nt_charts."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ id }) => {
    try {
      const bridge = bridgeOrThrow();
      await bridge.ensureCompatible();
      const shot = await bridge.request<Record<string, unknown> & { pngBase64?: string }>(
        "GET",
        `/chart/screenshot?id=${encodeURIComponent(id)}`,
      );
      const { pngBase64, ...meta } = shot;
      if (!pngBase64) throw new Error("The bridge returned no image for that chart.");
      return {
        content: [
          { type: "image" as const, data: pngBase64, mimeType: "image/png" },
          { type: "text" as const, text: JSON.stringify(meta, null, 2) },
        ],
      };
    } catch (error) {
      return failure(error);
    }
  },
);

server.registerTool(
  "nt_connections",
  {
    title: "Connections",
    description: "Every NinjaTrader connection with its order and price status and the accounts on it.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => call((bridge) => bridge.request("GET", "/connections")),
);

server.registerTool(
  "nt_templates",
  {
    title: "Saved templates",
    description:
      "ATM strategy templates (and which ones the risk guard allows for entries) and saved strategy templates per " +
      "strategy, keyed by the name nt_strategy_start takes.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => call((bridge) => bridge.request("GET", "/templates")),
);

function exportPath(kind: string, instrument: string, from: string, to: string, file?: string): string {
  if (file) return file;
  const safe = instrument.replace(/[^A-Za-z0-9-]+/g, "_");
  return join(homedir(), "Documents", "NinjaTrader 8", "HunterMcp", "exports", `${kind}_${safe}_${from}_${to}.txt`);
}

if (full) for (const kind of ["minutes", "ticks"] as const) {
  server.registerTool(
    `nt_export_${kind}`,
    {
      title: kind === "minutes" ? "Export 1-minute bars to a file" : "Export ticks to a file",
      description:
        (kind === "minutes"
          ? "Writes every 1-minute bar of one contract over a date range (at most 120 days) to a text file, one bar per line. "
          : "Writes every tick of one contract over a date range (at most 8 days) to a text file, one tick per line. ") +
        "Returns the path and line count, not the data, so large ranges do not flood the conversation. Read the file to analyse it. " +
        "timeZone is the zone the stamps are in, or 'unknown' with a note saying why.",
      inputSchema: {
        instrument: z.string().describe("One contract, e.g. 'NQ 12-26'."),
        from: z
          .string()
          .regex(STAMP_PATTERN)
          .describe("Start, yyyy-MM-dd or yyyy-MM-ddTHH:mm:ss, NinjaTrader local time. yyyyMMdd and yyyyMMddHHmmss also work."),
        to: z.string().regex(STAMP_PATTERN).describe("End, same format, after from. Not included."),
        tradingHours: z.string().optional().describe("Trading hours template, e.g. 'CME US Index Futures ETH'."),
        file: z.string().optional().describe("Where to write. Default Documents/NinjaTrader 8/HunterMcp/exports/."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ instrument, from: fromText, to: toText, tradingHours, file }) =>
      call(async (bridge) => {
        const from = compactStamp(fromText);
        const to = compactStamp(toText);
        const query = new URLSearchParams({ instrument, from, to });
        if (tradingHours) query.set("tradingHours", tradingHours);
        const text = await bridge.requestText(`/${kind}?${queryString(query)}`);
        const path = exportPath(kind, instrument, from, to, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text, "utf8");
        const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
        return {
          path, lines: lines.length, first: lines[0] ?? null, last: lines[lines.length - 1] ?? null,
          ...(await clock(bridge)),
        };
      }),
  );
}

// ── Order placement ──────────────────────────────────────────────────────────

if (full) server.registerTool(
  "nt_prepare_order",
  {
    title: "Describe an order (places nothing)",
    description:
      "Validates an order against every gate and returns a plain-English description of it plus a single-use " +
      "confirmation token. NOTHING IS SENT TO THE BROKER. Before nt_confirm_order, the person must approve the " +
      "returned summary in chat. The token expires in about a minute. " +
      "The AddOn's risk guard (see nt_risk) refuses entries it does not allow; an entry usually needs atmTemplate.",
    inputSchema: {
      account: z.string().describe("Account name, exactly as NinjaTrader shows it."),
      instrument: z.string().describe("Instrument name, e.g. 'ES 09-26'."),
      action: z.enum(["Buy", "Sell", "SellShort", "BuyToCover"]).describe("Order side."),
      quantity: z.number().int().min(1).describe("Contracts or shares."),
      orderType: z
        .enum(["Market", "Limit", "StopMarket", "StopLimit", "MIT"])
        .optional()
        .describe("Default Market."),
      limitPrice: z.number().optional().describe("Required for Limit and StopLimit."),
      stopPrice: z.number().optional().describe("Required for StopMarket, StopLimit and MIT."),
      atmTemplate: z
        .string()
        .optional()
        .describe(
          "ATM strategy template for the stop and target, one of nt_risk's atmTemplates. Required for entries when " +
            "requireAtmBracket is on; refused on exits.",
        ),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async (args) =>
    call(async (bridge) => {
      const result = await bridge.request<{ confirmToken: string; summary: string }>(
        "POST",
        "/order/prepare",
        { ...args, orderType: args.orderType ?? "Market" },
      );
      preparedSummaries.set(result.confirmToken, result.summary);
      return result;
    }),
);

if (full) server.registerTool(
  "nt_confirm_order",
  {
    title: "Place a prepared order (REAL ORDER)",
    description:
      "Submits an order that nt_prepare_order described. THIS PLACES A REAL ORDER and can lose money. " +
      "Only call it after the person said yes to the exact summary. " +
      "Both the token and the summary must be quoted back verbatim.",
    inputSchema: {
      confirmToken: z.string().describe("The token nt_prepare_order returned."),
      acknowledgedSummary: z
        .string()
        .describe("The summary string from nt_prepare_order, copied exactly. Proves this call read what it confirms."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async ({ confirmToken, acknowledgedSummary }) =>
    call(async (bridge) => {
      const expected = preparedSummaries.get(confirmToken);
      if (expected === undefined) {
        throw new Error(
          "That token was not issued by this session, or has already been used. Call nt_prepare_order again.",
        );
      }
      if (expected !== acknowledgedSummary) {
        throw new Error(
          `acknowledgedSummary does not match the prepared order.\n  prepared: ${expected}\n  supplied: ${acknowledgedSummary}\n` +
            `Refusing to submit an order whose description does not match the one that was approved.`,
        );
      }
      preparedSummaries.delete(confirmToken);
      return bridge.request("POST", "/order/confirm", { confirmToken });
    }),
);

if (full) server.registerTool(
  "nt_cancel_orders",
  {
    title: "Cancel working orders",
    description:
      "Cancels working orders. With an orderId, cancels that one; without, cancels every working order on the account. " +
      "Without an orderId it is refused while the account has an open position, because that would cancel the " +
      "protective stop and target too; pass allowWithOpenPosition: true to do it anyway.",
    inputSchema: {
      account: z.string().describe("Account name."),
      orderId: z.string().optional().describe("A single order to cancel. Omit to cancel all working orders."),
      allowWithOpenPosition: z
        .boolean()
        .optional()
        .describe("Cancel every working order even though the account has an open position. Default false."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async (args) => call((bridge) => cancelOrders(bridge, args)),
);

if (full) server.registerTool(
  "nt_change_order",
  {
    title: "Change a working order",
    description:
      "Moves the limit or stop price of a working order, or reduces its quantity, for example trailing an ATM stop " +
      "(name Stop1) or moving a target. The AddOn refuses a quantity increase and refuses moving a protective stop " +
      "further from the market.",
    inputSchema: {
      account: z.string().describe("Account name."),
      orderId: z.string().describe("Order id from nt_orders."),
      limitPrice: z.number().positive().optional().describe("New limit price (Limit and StopLimit)."),
      stopPrice: z.number().positive().optional().describe("New stop price (StopMarket, StopLimit, MIT)."),
      quantity: z.number().int().min(1).optional().describe("New, smaller quantity."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async (args) => call((bridge) => bridge.request("POST", "/order/change", args)),
);

if (full) server.registerTool(
  "nt_flatten",
  {
    title: "Flatten positions (REAL ORDERS)",
    description:
      "Closes positions at market, cancelling working orders first so a resting stop cannot re-open the position. " +
      "THIS SENDS REAL ORDERS. With an instrument, flattens that one; without, flattens everything on the account.",
    inputSchema: {
      account: z.string().describe("Account name."),
      instrument: z.string().optional().describe("A single instrument. Omit to flatten every open position."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async (args) => call((bridge) => bridge.request("POST", "/flatten", args)),
);

// ── Strategies and history (simulation accounts only) ────────────────────────
// The AddOn refuses any account whose provider is not Simulator or Playback,
// whatever config.json says. These tools cannot run a strategy on a live account.

server.registerTool(
  "nt_strategies",
  {
    title: "Running strategies",
    description:
      "Every strategy NinjaTrader knows about (Strategies tab and charts): id, type, account, instrument, state, enabled, position and real-time P/L.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => call((bridge) => bridge.request("GET", "/strategies")),
);

if (full) server.registerTool(
  "nt_strategy_start",
  {
    title: "Start a strategy (SIMULATION ACCOUNTS ONLY)",
    description:
      "Adds and enables a strategy from a saved template, as the Control Center Strategies tab does. " +
      "It will then trade automatically on the account. Refused for any non-simulation account. " +
      "Returns at once; check nt_strategies for the result.",
    inputSchema: {
      account: z.string().describe("Simulation account, e.g. Sim101."),
      strategy: z
        .string()
        .describe(
          "Strategy class with its folder namespace, e.g. 'HuntersAlgos.HunterEMA_NT'; '.Name' for one in the root " +
            "namespace. A bare 'Name' is read as HuntersAlgos.Name.",
        ),
      template: z.string().describe("Saved strategy template name (without .xml)."),
      instrument: z.string().describe("Instrument, e.g. 'ES 12-26'."),
      tradingHours: z.string().optional().describe("Trading hours template. Default 'CME US Index Futures ETH'."),
      barsType: z
        .enum(["Minute", "Second", "Tick", "Range", "Volume", "Day"])
        .optional()
        .describe("Bar type. Default Minute."),
      barsValue: z.number().int().min(1).optional().describe("Bar size in units of barsType (minutes, ticks, range ticks...). Default 1."),
      barsMinutes: z.number().int().min(1).optional().describe("Old name for barsValue, still accepted."),
      daysToLoad: z.number().int().min(1).optional().describe("Days of history to load. Default 5."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async ({ barsValue, barsMinutes, ...args }) =>
    call((bridge) => {
      if (barsValue !== undefined && barsMinutes !== undefined && barsValue !== barsMinutes)
        throw new Error("barsValue and barsMinutes disagree. Pass barsValue only.");
      const bars = barsValue ?? barsMinutes;
      // The bridge still reads the bar size from "barsMinutes", whatever the bars type.
      return bridge.request("POST", "/strategy/start", {
        ...args,
        strategy: strategyName(args.strategy),
        ...(bars === undefined ? {} : { barsMinutes: bars }),
      });
    }),
);

if (full) server.registerTool(
  "nt_strategy_stop",
  {
    title: "Stop a strategy (SIMULATION ACCOUNTS ONLY)",
    description: "Disables a strategy by id (from nt_strategies) and by default removes it from the Strategies tab.",
    inputSchema: {
      id: z.string().describe("Strategy id from nt_strategies."),
      remove: z.boolean().optional().describe("Remove after disabling. Default true."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async (args) => call((bridge) => bridge.request("POST", "/strategy/stop", args)),
);

if (full) server.registerTool(
  "nt_history_reload",
  {
    title: "Reload minute history",
    description:
      "Deletes the stored 1-minute history for an instrument and date range and downloads it again from the connected feed, " +
      "like Historical Data Manager. Refused while a running strategy uses the instrument. Poll nt_history_status.",
    inputSchema: {
      instrument: z.string().describe("Instrument, e.g. 'NQ 09-24'."),
      from: z.string().regex(DAY_PATTERN).describe("First day, yyyy-MM-dd (yyyyMMdd also works)."),
      to: z.string().regex(DAY_PATTERN).describe("Last day, yyyy-MM-dd (yyyyMMdd also works)."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async ({ instrument, from, to }) =>
    call((bridge) =>
      bridge.request("POST", "/history/reload", { instrument, from: dashedDate(from), to: dashedDate(to) })),
);

server.registerTool(
  "nt_history_status",
  {
    title: "History reload status",
    description:
      "State of the last nt_history_reload: idle, running, done or failed. NinjaTrader can report a download as failed " +
      "when the bars did arrive; with verify: true a 'failed' with no error text is checked by reading the range back, " +
      "and reported as done (bridgeState keeps the original) when every weekday in it has bars.",
    inputSchema: {
      verify: z.boolean().optional().describe("Read the reloaded range back when the bridge says failed. Can take minutes. Default false."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ verify }) => call((bridge) => historyStatus(bridge, verify)),
);

server.registerTool(
  "nt_data_coverage",
  {
    title: "Check stored minute data for holes",
    description:
      "Reads the 1-minute bars NinjaTrader has for one contract over a date range and reports what is missing or wrong: " +
      "weekdays with no bars, thin days, gaps inside the week, out-of-order or repeated stamps, bars whose high and low " +
      "do not contain them, and runs of flat bars with volume. Changes nothing and writes no file. It knows no holidays, " +
      "so a holiday shows as a missing day. Can take minutes on a long range.",
    inputSchema: {
      instrument: z.string().describe("One contract, e.g. 'NQ 03-27'."),
      from: z.string().regex(DAY_PATTERN).describe("First day, yyyy-MM-dd (yyyyMMdd also works)."),
      to: z.string().regex(DAY_PATTERN).describe("Last day, included, same format. At most 370 days after from."),
      tradingHours: z.string().optional().describe("Trading hours template, e.g. 'CME US Index Futures ETH'."),
      gapMinutes: z.number().int().min(2).optional().describe("Report gaps between bars longer than this. Default 90, which skips the daily break."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ instrument, from, to, tradingHours, gapMinutes }) =>
    call((bridge) => dataCoverage(bridge, instrument, from, to, tradingHours, gapMinutes)),
);

// ── Platform: compile and charts ─────────────────────────────────────────────
// None of these can place an order. They do what F5 in the NinjaScript Editor
// and a chart's Indicators dialog do.

server.registerTool(
  "nt_preflight",
  {
    title: "NinjaScript compile readiness",
    description: "Counts enabled strategies, positions (including simulation), working orders and pending builds without changing anything.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => call(preflight),
);

server.registerTool(
  "nt_verify_build",
  {
    title: "Check NinjaScript build artifacts",
    description: "Check the local custom DLL and PDB for the source checksum, path and expected property getters. This does not run the strategy.",
    inputSchema: {
      source: z.string().max(240).describe("Path relative to bin/Custom, e.g. Strategies/MyStrategy.cs"),
      properties: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)).min(1).max(32),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ source, properties }) => call(async bridge => verifyBuild(bridge.configPath, source, properties)),
);

if (!readonlyProfile) server.registerTool(
  "nt_compile",
  {
    title: "Compile NinjaScript (F5)",
    description: "Compile all NinjaScript and wait up to three minutes for the matching result and bridge reload. Reloads scripts. " +
      (codexProfile ? "Refuses enabled strategies, working orders or open positions. Check nt_preflight first." : "Check nt_preflight first."),
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async () => call(bridge => compile(bridge, codexProfile)),
);

if (full) server.registerTool(
  "nt_install",
  {
    title: "Install a NinjaScript file (copy, compile, verify)",
    description:
      "Copies one .cs file into NinjaTrader's bin/Custom tree (overwriting the file there), compiles all NinjaScript, " +
      "waits for the result, checks the built DLL and PDB against the source, and lists strategies and chart " +
      "indicators of that class that were open before and may still run the old build. Refused while strategies are " +
      "enabled, positions are open or orders are working, unless allowWhileActive is true. Allow four minutes. " +
      "A matching build is not a tested one.",
    inputSchema: {
      file: z.string().describe("Absolute path of the .cs file to install."),
      target: z.string().max(240).describe("Where it goes, relative to bin/Custom, e.g. Strategies/MyStrategy.cs. The folder must exist."),
      properties: z
        .array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/))
        .max(32)
        .optional()
        .describe("Property names the build must contain, as nt_verify_build takes them."),
      allowWhileActive: z.boolean().optional().describe("Install even though nt_preflight reports blockers. Default false."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  async (args) => call((bridge) => install(bridge, args)),
);

server.registerTool(
  "nt_compile_status",
  {
    title: "Last compile result",
    description: "Latest build ID, diagnostics and whether the bridge restarted since that compile started.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => call(async bridge => {
    const result = await bridge.request<CompileResult>("GET", compilePath);
    return { ...result, reloaded: reloaded(result) };
  }),
);

server.registerTool(
  "nt_indicators",
  {
    title: "Available indicators",
    description: "Every indicator type NinjaTrader has compiled, by name. Use a name with nt_chart_add_indicator.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => call((bridge) => bridge.request("GET", "/indicators")),
);

if (full) server.registerTool(
  "nt_chart_restore",
  {
    title: "Restore a chart window",
    description: "Un-minimises and brings a chart window to the front, so it can be screenshotted or edited.",
    inputSchema: { id: z.string().describe("Chart id from nt_charts.") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async (args) => call((bridge) => bridge.request("POST", "/chart/restore", args)),
);

if (full) server.registerTool(
  "nt_chart_add_indicator",
  {
    title: "Add an indicator to a chart",
    description:
      "Adds an indicator to the selected tab of a chart window, with its default settings plus any parameters given. " +
      "Indicators already on the chart keep their settings.",
    inputSchema: {
      id: z.string().describe("Chart id from nt_charts."),
      indicator: z.string().describe("Indicator name from nt_indicators, e.g. HunterDayRange."),
      parameters: z
        .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
        .optional()
        .describe("Property values by name, e.g. { \"LookbackSessions\": 30 }."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async (args) => call((bridge) => bridge.request("POST", "/chart/indicator/add", args)),
);

if (full) server.registerTool(
  "nt_chart_remove_indicator",
  {
    title: "Remove an indicator from a chart",
    description: "Removes every instance of an indicator from the selected tab of a chart window.",
    inputSchema: {
      id: z.string().describe("Chart id from nt_charts."),
      indicator: z.string().describe("Indicator name, e.g. HunterDayRange."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async (args) => call((bridge) => bridge.request("POST", "/chart/indicator/remove", args)),
);

if (full) server.registerTool(
  "nt_backtest",
  {
    title: "Run Strategy Analyzer backtests",
    description:
      "Queues one or more backtests in NinjaTrader's own Strategy Analyzer and returns an id for each at once; read them with " +
      "nt_backtest_status. They run one at a time in the background. Opens a Strategy Analyzer window behind the others if none " +
      "is open. Backtests only: no accounts and no orders. Needs the HunterSARunner AddOn.",
    inputSchema: {
      tests: z
        .array(
          z.object({
            strategy: z
              .string()
              .describe(
                'Class with its folder namespace, e.g. "HuntersAlgos.HunterEMA_NT"; ".Name" for one in the root ' +
                  'namespace. A bare "Name" is read as HuntersAlgos.Name.',
              ),
            template: z.string().describe("Saved strategy template name, without .xml."),
            instrument: z.string().describe('Full contract name, e.g. "NQ 03-27".'),
            barsType: z.string().optional().describe("NinjaTrader bars type, default Minute."),
            barsValue: z.number().int().positive(),
            from: z.string().regex(DAY_PATTERN).describe("First day, yyyy-MM-dd (yyyyMMdd also works)."),
            to: z.string().regex(DAY_PATTERN).describe("Last day, yyyy-MM-dd (yyyyMMdd also works)."),
            tradingHours: z.string().describe('Trading hours template, e.g. "CME US Index Futures ETH".'),
            includeCommission: z.boolean().optional().describe("Default false: results are gross."),
            slippage: z.number().min(0).optional().describe("Ticks per fill, default 0."),
            output: z.string().optional().describe("Absolute .csv path for the trades list. Default: HunterSARunner\\results."),
          }),
        )
        .min(1)
        .max(60),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async ({ tests }) =>
    call(async (bridge) =>
      queueBacktests(
        runnerRoot(bridge.configPath),
        tests.map((t) => ({ ...t, strategy: strategyName(t.strategy), from: dashedDate(t.from), to: dashedDate(t.to) })),
      )),
);

if (!codexProfile) server.registerTool(
  "nt_backtest_status",
  {
    title: "Backtest results",
    description:
      "State of backtests queued with nt_backtest: queued, running, ok, or the reason one was refused or failed. " +
      "When ok: trades, net profit, max drawdown, profit factor, winRate (percent of trades that won), " +
      "last6Months (trades, net profit and closed-trade drawdown over the six months ending at the test's last day), " +
      "gross (true when no commission was charged, so the figures are before costs) and the path of the trades CSV.",
    inputSchema: { ids: z.array(z.string().regex(/^[\w.#-]+$/)).min(1).max(60) },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ ids }) =>
    call(async (bridge) => {
      const root = runnerRoot(bridge.configPath);
      return ids.map((id) => backtestStatus(root, id));
    }),
);

if (!codexProfile) server.registerTool(
  "nt_backtest_queue",
  {
    title: "Backtest queue",
    description:
      "The backtest HunterSARunner is working on and the ones still waiting, in the order it will take them, " +
      "and whether a STOP file is holding them all back.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () => call(async (bridge) => backtestQueue(runnerRoot(bridge.configPath, true))),
);

if (full) server.registerTool(
  "nt_backtest_cancel",
  {
    title: "Cancel queued backtests",
    description:
      "Takes backtests that have not started out of the queue; nt_backtest_status then reports them as cancelled. " +
      "A backtest that is already running is not stopped: HunterSARunner cannot abort a Strategy Analyzer run.",
    inputSchema: {
      ids: z.array(z.string().regex(/^[\w.#-]+$/)).min(1).max(60).optional().describe("Ids from nt_backtest."),
      all: z.boolean().optional().describe("Cancel every waiting backtest instead of naming them."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async ({ ids, all }) =>
    call(async (bridge) => {
      if (!ids === !all) throw new Error("Pass either ids or all: true.");
      const root = runnerRoot(bridge.configPath, true);
      return cancelBacktests(root, ids ?? backtestQueue(root).queued.map((q) => q.id));
    }),
);

const transport = new StdioServerTransport();
await server.connect(transport);

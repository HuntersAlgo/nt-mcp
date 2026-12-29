import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Strategy Analyzer backtests, run by the HunterSARunner AddOn.
 *
 * That AddOn takes request files, not HTTP: one <id>.request.json per backtest in
 * requests\, answered by <id>.response.json in responses\. It runs them one at a
 * time, oldest first, so queueing several files is a batch.
 */
export interface BacktestRequest {
  strategy: string;
  template: string;
  instrument: string;
  barsType?: string | undefined;
  barsValue: number;
  from: string;
  to: string;
  tradingHours: string;
  includeCommission?: boolean | undefined;
  slippage?: number | undefined;
  output?: string | undefined;
}

interface RunnerResponse {
  status: string;
  message?: string;
  env?: Record<string, string>;
  runs?: { summary?: Record<string, unknown> }[];
  output?: string;
  openedSaWindow?: boolean;
  warnings?: string[];
  seconds?: number;
}

/** HunterSARunner's folder sits next to the bridge's own, under Documents\NinjaTrader 8. */
export function runnerRoot(configPath: string, allowStopped = false): string {
  const root = join(dirname(configPath), "..", "HunterSARunner");
  if (!existsSync(join(root, "requests")))
    throw new Error(`HunterSARunner is not installed: ${root} has no requests folder. Compile HunterSARunner.cs in NinjaTrader.`);
  if (!allowStopped && existsSync(join(root, "STOP")))
    throw new Error(`Backtests are stopped: remove ${join(root, "STOP")} to allow them.`);
  return root;
}

export function queueBacktests(root: string, tests: BacktestRequest[]) {
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 17);
  return tests.map((test, index) => {
    const id = `mcp_${stamp}_${String(index + 1).padStart(2, "0")}`;
    const output = test.output ?? join(root, "results", `${id}.csv`);
    const path = join(root, "requests", `${id}.request.json`);
    // Two runs: a strategy that checks its licence takes no trades on the first. The CSV is the second run's.
    writeFileSync(`${path}.tmp`, JSON.stringify({ ...test, id, mode: "run", runs: 2, output }, null, 1));
    renameSync(`${path}.tmp`, path);
    return { id, strategy: test.strategy, template: test.template, instrument: test.instrument, output };
  });
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as T;
}

/** One line of the runner's trades CSV. Names are quoted when they hold a comma. */
function csvFields(line: string): string[] {
  const out: string[] = [];
  let field = "", quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { out.push(field); field = ""; }
    else field += c;
  }
  out.push(field);
  return out;
}

/** "-$2500.00" (how the runner writes it) and "($5.00)" as numbers. */
function money(text: string): number {
  const n = Number(text.replace(/[$,()\s]/g, ""));
  return /^\(.*\)$/.test(text.trim()) ? -n : n;
}

/** Each trade's exit (yyyy-MM-ddTHH:mm:ss), profit and commission from the trades CSV the runner wrote. */
export function readTrades(csvPath: string) {
  const lines = readFileSync(csvPath, "utf8").replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.length > 0);
  const header = csvFields(lines[0] ?? "");
  const [exit, profit, commission] = ["Exit time", "Profit", "Commission"].map((name) => header.indexOf(name));
  if (exit === undefined || profit === undefined || commission === undefined || exit < 0 || profit < 0 || commission < 0)
    throw new Error("the trades CSV has no Exit time, Profit and Commission columns");
  return lines.slice(1).map((line) => {
    const f = csvFields(line);
    // The runner writes dd/MM/yyyy HH:mm:ss whatever the machine's locale.
    const m = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}:\d{2}:\d{2})$/.exec(f[exit] ?? "");
    if (!m) throw new Error(`unreadable exit time '${f[exit]}' in the trades CSV`);
    return { exit: `${m[3]}-${m[2]}-${m[1]}T${m[4]}`, profit: money(f[profit] ?? ""), commission: money(f[commission] ?? "") };
  });
}

/** The day six calendar months before a yyyy-MM-dd day, clamped to the month's length. */
function sixMonthsBefore(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const first = new Date(Date.UTC(y, m - 1 - 6, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return first.toISOString().slice(0, 10);
}

/** Trades, net and closed-trade drawdown (peak to trough from 0, as the runner counts it) over the six months to `to`. */
export function lastSixMonths(trades: { exit: string; profit: number }[], to: string) {
  const from = sixMonthsBefore(to);
  let cum = 0, peak = 0, drawdown = 0, count = 0;
  for (const t of trades) {
    if (t.exit < `${from}T00:00:00`) continue;
    count++;
    cum += t.profit;
    if (cum > peak) peak = cum;
    if (cum - peak < drawdown) drawdown = cum - peak;
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  return { from, to, trades: count, netProfit: round(cum), maxDrawdown: round(drawdown) };
}

export interface BacktestStatus {
  id: string;
  state: string;
  message?: string | undefined;
  trades?: unknown;
  netProfit?: unknown;
  maxDrawdown?: unknown;
  profitFactor?: unknown;
  /** Winning trades as a percentage of all trades. */
  winRate?: number | null;
  /** True when no commission was charged, so net profit is before costs. */
  gross?: boolean;
  last6Months?: ReturnType<typeof lastSixMonths> | null;
  resultNote?: string | undefined;
  env?: Record<string, string> | undefined;
  openedSaWindow?: boolean | undefined;
  output?: string | undefined;
  warnings?: string[] | undefined;
  seconds?: number | undefined;
}

export function backtestStatus(root: string, id: string): BacktestStatus {
  const answer = join(root, "responses", `${id}.response.json`);
  const kept = join(root, "responses", `${id}.request.json`);
  if (existsSync(answer)) {
    const r = readJson<RunnerResponse>(answer);
    const summary = r.runs?.at(-1)?.summary;
    const base = {
      id, state: r.status, message: r.message || undefined, trades: summary?.["trades"], netProfit: summary?.["netProfit"],
      maxDrawdown: summary?.["maxDrawdown"],
    };
    const rest = {
      env: r.env, openedSaWindow: r.openedSaWindow, output: r.output,
      warnings: r.warnings?.length ? r.warnings : undefined, seconds: r.seconds,
    };
    if (r.status !== "ok" || !summary) return { ...base, ...rest };

    const request = existsSync(kept) ? readJson<Partial<BacktestRequest>>(kept) : {};
    const count = Number(summary["trades"]), winners = Number(summary["winners"]);
    const winRate = count > 0 && Number.isFinite(winners) ? Math.round((winners / count) * 10000) / 100 : null;
    // Without the CSV, the request is the only word on commission.
    let gross = !request.includeCommission;
    let last6Months: ReturnType<typeof lastSixMonths> | null = null;
    let resultNote: string | undefined;
    try {
      if (!r.output) throw new Error("the runner named no trades CSV");
      const trades = readTrades(r.output);
      // A commission template that charges nothing leaves the result gross, whatever the request asked for.
      gross = trades.every((t) => t.commission === 0);
      const to = request.to ?? trades.at(-1)?.exit.slice(0, 10);
      if (to) last6Months = lastSixMonths(trades, to);
    } catch (error) {
      resultNote = `last6Months not computed and gross taken from the request alone: ${(error as Error).message}`;
    }
    return {
      ...base, profitFactor: summary["profitFactor"] ?? null, winRate, gross, last6Months, resultNote, ...rest,
    };
  }
  if (existsSync(join(root, "requests", `${id}.request.json`))) return { id, state: "queued" };
  if (existsSync(kept)) return { id, state: "running" };
  return { id, state: "unknown" };
}

/**
 * What the runner has not answered yet: the request it is working on, then the
 * waiting ones in the order it will take them (oldest file first).
 */
export function backtestQueue(root: string) {
  const describe = (dir: string, id: string) => {
    const path = join(root, dir, `${id}.request.json`);
    try {
      const q = readJson<Partial<BacktestRequest>>(path);
      return { id, strategy: q.strategy, template: q.template, instrument: q.instrument, from: q.from, to: q.to,
        since: statSync(path).mtime.toISOString() };
    } catch {
      return { id };
    }
  };
  const idsIn = (dir: string, suffix: string) =>
    readdirSync(join(root, dir)).filter((f) => f.endsWith(suffix)).map((f) => f.slice(0, -suffix.length));
  const answered = new Set(idsIn("responses", ".response.json"));
  const running = idsIn("responses", ".request.json").filter((id) => !answered.has(id)).map((id) => describe("responses", id));
  const queued = idsIn("requests", ".request.json")
    .map((id) => ({ id, at: statSync(join(root, "requests", `${id}.request.json`)).mtimeMs }))
    .sort((a, b) => a.at - b.at)
    .map(({ id }) => describe("requests", id));
  return { stopped: existsSync(join(root, "STOP")), running, queued };
}

/**
 * Takes waiting requests out of the queue. A backtest the runner has already
 * picked up cannot be stopped from here: HunterSARunner has no abort.
 */
export function cancelBacktests(root: string, ids: string[]) {
  return ids.map((id) => {
    const waiting = join(root, "requests", `${id}.request.json`);
    const kept = join(root, "responses", `${id}.request.json`);
    const answer = join(root, "responses", `${id}.response.json`);
    try {
      // Moved, not deleted: once it is out of requests\ the runner cannot pick it up, and the request stays on record.
      renameSync(waiting, kept);
    } catch {
      const state = backtestStatus(root, id).state;
      return {
        id, cancelled: false, state,
        note: state === "running"
          ? "Already running. HunterSARunner cannot abort a Strategy Analyzer run; wait for it to finish."
          : state === "unknown" ? "No such backtest." : "Already finished.",
      };
    }
    writeFileSync(answer, JSON.stringify({ id, status: "cancelled", message: "Cancelled by nt_backtest_cancel before it ran." }, null, 1));
    return { id, cancelled: true, state: "cancelled" };
  });
}

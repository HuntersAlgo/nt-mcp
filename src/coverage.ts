import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Bridge } from "./bridge.js";
import { compactStamp, dashedDate, nextDay } from "./format.js";

/** URLSearchParams writes a space as "+", which the bridge does not decode; "NQ 12-26" must arrive intact. */
export function queryString(query: URLSearchParams): string {
  return query.toString().replace(/\+/g, "%20");
}

/**
 * The zone NinjaTrader stamps bars in (Tools > Options > General), which is not
 * necessarily the machine's. The bridge does not report it, so the best evidence
 * on disk is what HunterSARunner wrote into its most recent response. If the
 * bridge ever adds timeZone to /health, that wins.
 */
export async function clock(bridge: Bridge): Promise<{ timeZone: string; timeZoneNote: string }> {
  const health = (await bridge.ensureCompatible()) as unknown as { timeZone?: unknown };
  if (typeof health.timeZone === "string" && health.timeZone)
    return { timeZone: health.timeZone, timeZoneNote: "Reported by the bridge." };
  const seen = runnerTimeZone(join(dirname(bridge.configPath), "..", "HunterSARunner", "responses"));
  if (seen)
    return {
      timeZone: seen.timeZone,
      timeZoneNote:
        `NinjaTrader's Tools > Options time zone as HunterSARunner recorded it at ${seen.at}. ` +
        "The bridge does not report it, so a change since then would not show here.",
    };
  return {
    timeZone: "unknown",
    timeZoneNote:
      "The bridge does not report NinjaTrader's time zone and no HunterSARunner response records one. Stamps are in the " +
      "zone set under Tools > Options > General; check it before any intraday test.",
  };
}

export function runnerTimeZone(responses: string): { timeZone: string; at: string } | null {
  if (!existsSync(responses)) return null;
  const newest = readdirSync(responses)
    .filter((f) => f.endsWith(".response.json"))
    .map((f) => ({ path: join(responses, f), at: statSync(join(responses, f)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
    .slice(0, 5); // a refused or cancelled request records no zone; look a few back
  for (const { path } of newest) {
    try {
      const r = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as {
        env?: { timeZone?: string };
        startedUtc?: string;
      };
      if (r.env?.timeZone && !r.env.timeZone.startsWith("error")) return { timeZone: r.env.timeZone, at: r.startedUtc ?? "an unknown time" };
    } catch {
      // unreadable: try the next
    }
  }
  return null;
}

/** Every 1-minute bar line from the first day to the last day, both included, paged under the bridge's 120-day cap. */
export async function fetchMinutes(bridge: Bridge, instrument: string, from: string, to: string, tradingHours?: string) {
  const first = dashedDate(from), end = nextDay(dashedDate(to));
  if (end <= first) throw new Error("to must not be before from.");
  if (Date.parse(end) - Date.parse(first) > 370 * 86_400_000) throw new Error("At most 370 days per call; page it.");
  const lines: string[] = [];
  for (let start = first; start < end; ) {
    const stop = [nextDay(start, 100), end].sort()[0]!;
    const query = new URLSearchParams({ instrument, from: compactStamp(start), to: compactStamp(stop) });
    if (tradingHours) query.set("tradingHours", tradingHours);
    const text = await bridge.requestText(`/minutes?${queryString(query)}`);
    for (const line of text.split(/\r?\n/)) if (line.length > 0) lines.push(line);
    start = stop;
  }
  return lines;
}

const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19);
const KEEP = 50;

/**
 * What is missing or wrong in a run of the bridge's /minutes lines
 * (`yyyyMMdd HHmmss;open;high;low;close;volume`, bar-end stamps, oldest first).
 * It knows no trading hours or holidays, so it reports and leaves the judging to the reader.
 */
export function analyseMinutes(lines: string[], from: string, to: string, gapMinutes = 90) {
  const perDay = new Map<string, number>();
  const badBars: { time: string; problem: string }[] = [];
  const outOfOrder: { time: string; after: string }[] = [];
  const gaps: { after: string; before: string; minutes: number }[] = [];
  const flatRuns: { from: string; to: string; bars: number }[] = [];
  let bad = 0, disorder = 0, flat = 0, zeroVolume = 0, bars = 0;
  let last = NaN, firstBar: string | null = null, run = 0, runStart = NaN;
  const endRun = () => {
    if (run >= 5) flatRuns.push({ from: iso(runStart), to: iso(last), bars: run });
    run = 0;
  };

  for (const line of lines) {
    const m = /^(\d{4})(\d{2})(\d{2}) (\d{2})(\d{2})(\d{2});([^;]+);([^;]+);([^;]+);([^;]+);([^;]+)$/.exec(line);
    if (!m) {
      if (bad++ < KEEP) badBars.push({ time: line.slice(0, 15), problem: "unreadable line" });
      continue;
    }
    const at = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
    const [open, high, low, close, volume] = m.slice(7, 12).map(Number) as [number, number, number, number, number];
    const time = iso(at);
    bars++;
    firstBar ??= time;
    const day = time.slice(0, 10);
    perDay.set(day, (perDay.get(day) ?? 0) + 1);

    const problem =
      ![open, high, low, close, volume].every(Number.isFinite) ? "a value is not a number"
      : Math.min(open, high, low, close) <= 0 ? "a price is zero or negative"
      : high < Math.max(open, close, low) || low > Math.min(open, close) ? "high or low does not contain the bar"
      : volume < 0 ? "negative volume"
      : null;
    if (problem && bad++ < KEEP) badBars.push({ time, problem });
    if (volume === 0) zeroVolume++;

    if (!Number.isNaN(last)) {
      if (at <= last) {
        if (disorder++ < KEEP) outOfOrder.push({ time, after: iso(last) });
      } else if (at - last > gapMinutes * 60_000 && !spansSaturday(last, at)) {
        gaps.push({ after: iso(last), before: time, minutes: Math.round((at - last) / 60_000) });
      }
    }
    if (high === low && volume > 0) {
      flat++;
      if (run++ === 0) runStart = at;
    } else endRun();
    last = Number.isNaN(last) ? at : Math.max(last, at);
  }
  endRun();

  const counts = [...perDay.entries()].filter(([day]) => isWeekday(day)).map(([, n]) => n).sort((a, b) => a - b);
  const median = counts[Math.floor(counts.length / 2)] ?? 0;
  const missingDays: string[] = [];
  const thinDays: { day: string; bars: number }[] = [];
  for (let day = dashedDate(from), end = dashedDate(to); day <= end; day = nextDay(day)) {
    if (!isWeekday(day)) continue;
    const n = perDay.get(day) ?? 0;
    if (n === 0) missingDays.push(day);
    else if (n < median / 2) thinDays.push({ day, bars: n });
  }

  return {
    bars, firstBar, lastBar: Number.isNaN(last) ? null : iso(last),
    daysWithBars: perDay.size, medianBarsPerWeekday: median,
    missingDays, thinDays,
    gaps: { count: gaps.length, longerThanMinutes: gapMinutes, list: gaps.slice(0, KEEP) },
    outOfOrder: { count: disorder, list: outOfOrder },
    badBars: { count: bad, list: badBars },
    flatWithVolume: { count: flat, runsOfFiveOrMore: flatRuns.slice(0, KEEP) },
    zeroVolumeBars: zeroVolume,
    note:
      "Days are calendar days of the bar-end stamp, in the stamps' own zone. missingDays are Monday to Friday with no " +
      "bar and thinDays have under half the median; exchange holidays and half days show up in both. Gaps across a " +
      "weekend are left out. A flat bar with volume is normal on a quiet minute; a run of them is a stuck feed.",
  };
}

function isWeekday(day: string): boolean {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return dow >= 1 && dow <= 5;
}

function spansSaturday(a: number, b: number): boolean {
  for (let day = Math.floor(a / 86_400_000); day <= Math.floor(b / 86_400_000); day++)
    if (new Date(day * 86_400_000).getUTCDay() === 6) return true;
  return false;
}

export async function dataCoverage(bridge: Bridge, instrument: string, from: string, to: string, tradingHours?: string, gapMinutes?: number) {
  const lines = await fetchMinutes(bridge, instrument, from, to, tradingHours);
  return {
    instrument, from: dashedDate(from), to: dashedDate(to), ...(await clock(bridge)),
    ...analyseMinutes(lines, from, to, gapMinutes),
  };
}

/**
 * The bridge calls a reload "failed" when NinjaTrader's download callback hands
 * back false, and NinjaTrader has done that for reloads whose bars did arrive.
 * That cannot be fixed from here, so a failure with no error text is marked as
 * unconfirmed, and with verify the reloaded range is read back and judged on what is in it.
 */
export async function historyStatus(bridge: Bridge, verify?: boolean) {
  const status = await bridge.request<Record<string, unknown>>("GET", "/history/status");
  if (status["state"] !== "failed" || status["error"]) return status;
  const note =
    "The bridge reports 'failed' whenever NinjaTrader's download callback returns false, which it has done for reloads " +
    "that did load. ";
  const { instrument, from, to } = status as { instrument?: string; from?: string; to?: string };
  if (!verify || !instrument || !from || !to)
    return { ...status, note: note + "Call again with verify: true to read the range back and check it for bars." };
  const report = analyseMinutes(await fetchMinutes(bridge, instrument, from, to), from, to);
  const loaded = report.bars > 0 && report.missingDays.length === 0;
  return {
    ...status,
    state: loaded ? "done" : "failed",
    bridgeState: "failed",
    verified: { bars: report.bars, firstBar: report.firstBar, lastBar: report.lastBar, missingDays: report.missingDays, thinDays: report.thinDays },
    note: note + (loaded
      ? "The range was read back and every weekday in it has bars, so it is reported as done."
      : "The range was read back and is empty or has weekdays with no bars (a holiday also looks like that)."),
  };
}

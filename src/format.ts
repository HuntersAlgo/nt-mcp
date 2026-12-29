/**
 * One format per concept. The two AddOns disagree with each other (the bridge's
 * exports want yyyyMMdd, its history reload and the backtest runner want
 * yyyy-MM-dd), so every tool accepts either and this file turns it into the one
 * the endpoint behind it takes.
 */

const DATE = /^(\d{4})-?(\d{2})-?(\d{2})(?:[T ]?(\d{2}):?(\d{2}):?(\d{2}))?$/;

/** For zod: a day as yyyy-MM-dd (canonical) or yyyyMMdd. */
export const DAY_PATTERN = /^\d{4}-?\d{2}-?\d{2}$/;
/** For zod: a day, or a day with a time (yyyy-MM-ddTHH:mm:ss or yyyyMMddHHmmss). */
export const STAMP_PATTERN = DATE;

function parts(text: string): string[] {
  const m = DATE.exec(text.trim());
  if (!m) throw new Error(`'${text}' is not a date. Use yyyy-MM-dd (yyyyMMdd is also accepted).`);
  const [, y, mo, d, h, mi, s] = m as unknown as string[];
  const day = new Date(Date.UTC(+y!, +mo! - 1, +d!));
  if (day.getUTCMonth() !== +mo! - 1 || day.getUTCDate() !== +d!)
    throw new Error(`'${text}' is not a real calendar date.`);
  return [y!, mo!, d!, h ?? "", mi ?? "", s ?? ""];
}

/** yyyy-MM-dd, whatever came in. Any time of day is dropped. */
export function dashedDate(text: string): string {
  const [y, mo, d] = parts(text);
  return `${y}-${mo}-${d}`;
}

/** yyyyMMdd, or yyyyMMddHHmmss when a time was given: what the bridge's /minutes and /ticks take. */
export function compactStamp(text: string): string {
  return parts(text).join("");
}

/** yyyy-MM-ddTHH:mm:ss, midnight when no time was given: sorts against the bridge's own "s" format stamps. */
export function isoStamp(text: string): string {
  const [y, mo, d, h, mi, s] = parts(text);
  return `${y}-${mo}-${d}T${h || "00"}:${mi || "00"}:${s || "00"}`;
}

/** The day after a yyyy-MM-dd day, as yyyy-MM-dd. */
export function nextDay(dashed: string, days = 1): string {
  return new Date(Date.parse(`${dashed}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * The one strategy name both AddOns read the same way: "HuntersAlgos.Name" for the
 * Hunters Algos folder, ".Name" for the root Strategies namespace.
 * "Name", "HuntersAlgos.Name", ".HuntersAlgos.Name" and the full
 * "NinjaTrader.NinjaScript.Strategies.HuntersAlgos.Name" all give "HuntersAlgos.Name".
 */
export function strategyName(text: string): string {
  let s = text.trim().replace(/^NinjaTrader\.NinjaScript\.Strategies\./, "");
  if (s.startsWith(".")) {
    const rest = s.slice(1).trim();
    return rest.includes(".") ? rest : `.${rest}`;
  }
  return s.includes(".") ? s : `HuntersAlgos.${s}`;
}

import type { Bridge } from "./bridge.js";
import { isoStamp } from "./format.js";

export interface CancelArgs {
  account: string;
  orderId?: string | undefined;
  allowWithOpenPosition?: boolean | undefined;
}

/**
 * Cancel-all takes the protective stop and target with it, which leaves an open
 * position with nothing behind it. So without an orderId it is refused while the
 * account holds a position, unless the caller says in so many words that it means it.
 */
export async function cancelOrders(bridge: Bridge, { account, orderId, allowWithOpenPosition }: CancelArgs) {
  if (!orderId && !allowWithOpenPosition) {
    const positions = await bridge.request<{ instrument?: string; marketPosition?: string; quantity: number }[]>(
      "GET", `/positions?account=${encodeURIComponent(account)}`);
    if (!Array.isArray(positions)) throw new Error("Cancel refused: the bridge did not return the account's positions.");
    const open = positions.filter((p) => p?.quantity !== 0);
    if (open.length > 0)
      throw new Error(
        `Cancel-all refused: ${account} has an open position (` +
          open.map((p) => `${p.marketPosition ?? ""} ${p.quantity} ${p.instrument ?? ""}`.trim()).join(", ") +
          "). Cancelling every working order would also cancel its protective stop and target. " +
          "Pass orderId to cancel one order, or allowWithOpenPosition: true to cancel them all anyway.",
      );
  }
  return bridge.request("POST", "/order/cancel", orderId ? { account, orderId } : { account });
}

const DONE = ["filled", "cancelled", "rejected"];

interface Stamped { time?: string; state?: string; instrument?: string }

function newestFirst<T extends Stamped>(rows: T[]): T[] {
  return [...rows].sort((a, b) => (b.time ?? "").localeCompare(a.time ?? ""));
}

/** state is an order state by name, or "working" for everything not filled, cancelled or rejected. */
export function filterOrders<T extends Stamped>(rows: T[], state?: string, since?: string, limit?: number): T[] {
  let out = rows;
  if (state) {
    const want = state.toLowerCase();
    out = out.filter((o) => {
      const has = (o.state ?? "").toLowerCase();
      return want === "working" ? !DONE.includes(has) : has === want;
    });
  }
  if (since) { const from = isoStamp(since); out = out.filter((o) => (o.time ?? "") >= from); }
  if (since || limit) out = newestFirst(out);
  return limit ? out.slice(0, limit) : out;
}

export function filterExecutions<T extends Stamped>(rows: T[], since?: string, instrument?: string, limit = 50): T[] {
  let out = rows;
  if (since) { const from = isoStamp(since); out = out.filter((e) => (e.time ?? "") >= from); }
  if (instrument) {
    const want = instrument.toLowerCase();
    out = out.filter((e) => {
      const has = (e.instrument ?? "").toLowerCase();
      return has === want || has.startsWith(`${want} `);
    });
  }
  return newestFirst(out).slice(0, limit);
}

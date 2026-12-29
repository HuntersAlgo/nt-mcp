/**
 * Talks to the bridge without MCP in the way, so a failure can be attributed to
 * one side or the other. Read-only: it never touches an order endpoint.
 *
 *   npm run build && npm run smoke
 */
import { Bridge, loadConfig } from "./bridge.js";

const checks: Array<[string, () => Promise<unknown>]> = [];
let passed = 0;
let failed = 0;

function check(name: string, work: () => Promise<unknown>) {
  checks.push([name, work]);
}

const config = loadConfig();
console.log(`config      ${config.path}`);
console.log(`bridge      http://127.0.0.1:${config.port}/`);
console.log("");

const bridge = new Bridge(config);

check("health + protocol version", async () => {
  const health = await bridge.ensureCompatible();
  if (!Array.isArray(health.accounts)) throw new Error("health returned no accounts array");
  return `protocol ${health.protocolVersion}, ${health.accounts.length} account(s), trading ${
    health.tradingEnabled ? "ENABLED" : "disabled"
  }`;
});

check("accounts", async () => {
  const accounts = await bridge.request<unknown[]>("GET", "/accounts");
  return `${accounts.length} account(s)`;
});

// A regression guard for a real bug: isSimulation was read through
// Connection.Options.Provider, which is null for an account that is not
// currently connected, so every account -- Sim101 included -- reported as live.
// That direction is safe, but it made allowLiveAccounts necessary to trade the
// simulator, which is exactly backwards.
check("simulator accounts are recognised as simulation", async () => {
  const accounts = await bridge.request<Array<{ name: string; provider: string; isSimulation: boolean }>>(
    "GET",
    "/accounts",
  );
  const simulated = accounts.filter((a) => a.provider === "Simulator" || a.provider === "Playback");
  if (simulated.length === 0) return "no simulator accounts on this machine, nothing to check";

  const wrong = simulated.filter((a) => !a.isSimulation);
  if (wrong.length > 0) {
    throw new Error(`reported as live: ${wrong.map((a) => `${a.name} (${a.provider})`).join(", ")}`);
  }
  return simulated.map((a) => a.name).join(", ");
});

check("positions", async () => {
  const positions = await bridge.request<unknown[]>("GET", "/positions");
  return `${positions.length} open`;
});

check("orders", async () => {
  const orders = await bridge.request<unknown[]>("GET", "/orders");
  return `${orders.length} order(s)`;
});

check("executions", async () => {
  const executions = await bridge.request<unknown[]>("GET", "/executions?limit=5");
  return `${executions.length} fill(s)`;
});

// Instrument and bars are the two read endpoints that go outside NinjaTrader's
// in-memory state, so they are the two that can fail while everything else
// passes.
//
// The symbol is derived from today's date rather than hardcoded: futures
// contracts expire, and a test pinned to "ES 12-26" starts failing in December
// for a reason that has nothing to do with the code. The next four quarterly
// months are tried in order and the first that resolves is used.
// SMOKE_INSTRUMENT overrides the whole thing.
function quarterlyCandidates(root: string): string[] {
  const now = new Date();
  const out: string[] = [];
  for (let ahead = 0; out.length < 4; ahead += 1) {
    const when = new Date(now.getFullYear(), now.getMonth() + ahead, 1);
    const month = when.getMonth() + 1;
    if (month % 3 !== 0) continue;
    out.push(`${root} ${String(month).padStart(2, "0")}-${String(when.getFullYear() % 100).padStart(2, "0")}`);
  }
  return out;
}

async function resolveSymbol(): Promise<string> {
  const override = process.env.SMOKE_INSTRUMENT;
  if (override) return override;

  for (const candidate of quarterlyCandidates("ES")) {
    try {
      const details = await bridge.request<{ tickSize: number }>(
        "GET",
        `/instrument?name=${encodeURIComponent(candidate)}`,
      );
      if (details.tickSize > 0) return candidate;
    } catch {
      // try the next contract
    }
  }
  throw new Error("no ES quarterly contract resolved; set SMOKE_INSTRUMENT");
}

const symbol = await resolveSymbol();

check(`instrument details (${symbol})`, async () => {
  const details = await bridge.request<{ tickSize: number; pointValue: number; hasSeenMarketData: boolean }>(
    "GET",
    `/instrument?name=${encodeURIComponent(symbol)}`,
  );
  if (!(details.tickSize > 0)) throw new Error("tickSize came back as 0, which no real instrument has");
  return `tick ${details.tickSize}, point value ${details.pointValue}, subscribed ${details.hasSeenMarketData}`;
});

check(`historical bars (${symbol})`, async () => {
  const result = await bridge.request<{ count: number; bars: Array<{ time: string; close: number }> }>(
    "GET",
    `/bars?instrument=${encodeURIComponent(symbol)}&count=5&periodType=day`,
  );
  if (result.count === 0) throw new Error("no bars returned");
  const last = result.bars[result.bars.length - 1];
  return `${result.count} daily bars, last ${last?.time} close ${last?.close}`;
});

check("unknown endpoint is a 404, not a crash", async () => {
  try {
    await bridge.request("GET", "/does-not-exist");
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
  throw new Error("an unknown endpoint answered instead of refusing");
});

for (const [name, work] of checks) {
  try {
    const detail = await work();
    passed += 1;
    console.log(`  ok    ${name.padEnd(42)} ${detail ?? ""}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAIL  ${name.padEnd(42)} ${(error as Error).message}`);
  }
}

console.log("");
console.log(`${passed} passed, ${failed} failed`);

// exitCode rather than process.exit(): exiting while fetch's keep-alive socket is
// still open trips a libuv assertion on Windows, which prints a crash after a
// clean run and makes a passing test look like a failing one.
process.exitCode = failed === 0 ? 0 : 1;

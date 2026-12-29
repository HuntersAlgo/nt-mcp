import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, isAbsolute } from "node:path";
import type { Bridge } from "./bridge.js";

export interface CompileResult {
  state?: string;
  id?: string;
  startedUtc?: string;
  finishedUtc?: string;
  bridgeStartedUtc?: string;
  [key: string]: unknown;
}

export const compilePath = "/ninjascript/compile";

export function reloaded(result: CompileResult): boolean {
  // The replacement AddOn can start before the old compiler thread writes finishedUtc.
  const start = Date.parse(result.startedUtc ?? result.finishedUtc ?? "");
  const restart = Date.parse(result.bridgeStartedUtc ?? "");
  return result.state === "succeeded" && restart > start;
}

export async function preflight(bridge: Bridge) {
  type Strategy = { isEnabled: boolean; position: string };
  const [strategies, positions, orders, last] = await Promise.all([
    bridge.request<Strategy[]>("GET", "/strategies"),
    bridge.request<{ quantity: number }[]>("GET", "/positions"),
    bridge.request<{ state: string }[]>("GET", "/orders"),
    bridge.request<CompileResult>("GET", compilePath),
  ]);
  if (!Array.isArray(strategies) || !Array.isArray(positions) || !Array.isArray(orders)
      || !strategies.every(s => typeof s?.isEnabled === "boolean" && typeof s.position === "string")
      || !positions.every(p => Number.isFinite(p?.quantity))
      || !["idle", "succeeded", "failed", "none", "running"].includes(last?.state ?? ""))
    throw new Error("Incomplete bridge state. Compile refused.");
  const enabled = strategies.filter(s => s.isEnabled).length;
  const active = strategies.filter(s => s.position && !/^flat(?: 0)?$/i.test(s.position)).length;
  const open = positions.filter(p => p.quantity !== 0).length;
  const working = orders.filter(o => !["Filled", "Cancelled", "Rejected"].includes(o?.state)).length;
  const blockers = [
    ...(enabled ? ["Enabled strategies"] : []),
    ...(active ? ["Strategy positions"] : []),
    ...(open ? ["Open positions (including simulation)"] : []),
    ...(working ? ["Working orders"] : []),
    ...(last.state === "running" ? ["Compile already running"] : []),
  ];
  return { canCompile: blockers.length === 0, blockers, strategies: strategies.length, enabled,
    strategyPositions: active, openPositions: open, workingOrders: working, lastState: last.state };
}

export async function compile(bridge: Bridge, guarded: boolean) {
  if (guarded) {
    const check = await preflight(bridge);
    if (!check.canCompile) throw new Error("Compile refused: " + check.blockers.join(", "));
  }
  const started = await bridge.request<{ id: string }>("POST", compilePath);
  if (!started.id) throw new Error("Missing compile id. Check nt_compile_status before retrying.");
  const deadline = Date.now() + 180_000;
  let last: CompileResult = { id: started.id, state: "running" };
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 2_000));
    let result: CompileResult;
    try {
      result = await bridge.request<CompileResult>("GET", compilePath);
    } catch {
      continue; // Native reload briefly takes the bridge offline.
    }
    if (result.id !== started.id) continue;
    last = result;
    if (last.state === "failed" || reloaded(last)) return { ...last, reloaded: reloaded(last) };
  }
  return { ...last, reloaded: false, note: "Timed out. Check nt_compile_status before retrying." };
}

/** NinjaTrader's bin/Custom folder, after checking that source is a plain relative .cs path inside it. */
export function customRoot(configPath: string, source: string): string {
  const root = realpathSync(join(dirname(configPath), "..", "bin", "Custom"));
  if (!/^(Strategies|Indicators|AddOns)\/(?:[\w .-]+\/)*[\w .-]+\.cs$/i.test(source)
      || source.split("/").some(x => x.startsWith(".") || x.endsWith(".") || x !== x.trim()))
    throw new Error("Expected a relative NinjaScript source path under Strategies, Indicators or AddOns.");
  return root;
}

// Verify against the actual local build. No source text or server credentials are returned.
export function verifyBuild(configPath: string, source: string, properties: string[]) {
  const root = customRoot(configPath, source);
  const file = realpathSync(join(root, source));
  const local = relative(root, file);
  if (local.startsWith("..") || isAbsolute(local) || !local.toLowerCase().endsWith(".cs"))
    throw new Error("Source is outside the custom script tree.");
  const bytes = readFileSync(file);
  const dll = readFileSync(join(root, "NinjaTrader.Custom.dll"));
  const pdb = readFileSync(join(root, "NinjaTrader.Custom.pdb"));
  const record = dll.indexOf("RSDS");
  const debugIdMatches = record >= 0 && record+20 <= dll.length && pdb.includes(dll.subarray(record+4, record+20));
  const sourcePathPresent = pdb.includes(file);
  // NinjaTrader compiles each source with a UTF-8 BOM in front, so a file saved without one never matches as it is.
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]);
  const checksum = ["sha256","sha1"].find(algorithm =>
    [bytes, withBom].some(b => pdb.includes(createHash(algorithm).update(b).digest())));
  const missing = properties.filter(p => !dll.includes(Buffer.from("get_" + p + "\0")));
  return { source, sha256: createHash("sha256").update(bytes).digest("hex"),
    debugIdMatches, sourcePathPresent, checksum: checksum ?? null, missing,
    matched: debugIdMatches && sourcePathPresent && !!checksum && missing.length === 0 };
}

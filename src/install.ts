import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import type { Bridge } from "./bridge.js";
import { compile, customRoot, preflight, verifyBuild } from "./compile.js";

export interface InstallArgs {
  file: string;
  target: string;
  properties?: string[] | undefined;
  allowWhileActive?: boolean | undefined;
}

interface Running { id?: string; type?: string; name?: string; account?: string; instrument?: string; state?: string }
interface Chart { id?: string; title?: string; instrument?: string; indicators?: { name?: string; type?: string }[] }

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/**
 * Copy one source file into NinjaTrader's script tree, compile, and check the
 * build really contains it: the steps of an install, in the order that makes
 * each one's failure visible. Nothing here proves the script behaves; only a
 * chart or a Strategy Analyzer run does.
 */
export async function install(bridge: Bridge, { file, target, properties, allowWhileActive }: InstallArgs) {
  if (!isAbsolute(file) || !file.toLowerCase().endsWith(".cs") || !existsSync(file))
    throw new Error("file must be the absolute path of an existing .cs file.");
  const root = customRoot(bridge.configPath, target);
  const destination = join(root, target);
  const folder = relative(root, realpathSync(dirname(destination)));
  if (folder.startsWith("..") || isAbsolute(folder)) throw new Error("target is outside the custom script tree.");

  const check = await preflight(bridge);
  if (!check.canCompile && !allowWhileActive)
    throw new Error(
      "Install refused, nothing copied: " + check.blockers.join(", ") +
        ". A compile reloads every script. Pass allowWhileActive: true to install anyway.",
    );
  const [strategiesBefore, chartsBefore] = await Promise.all([
    bridge.request<Running[]>("GET", "/strategies"),
    bridge.request<Chart[]>("GET", "/charts"),
  ]);

  const bytes = readFileSync(file);
  const previousSha256 = existsSync(destination) ? sha256(readFileSync(destination)) : null;
  const copied = previousSha256 !== sha256(bytes);
  if (copied) copyFileSync(file, destination);

  const compiled = await compile(bridge, false);
  let build: ReturnType<typeof verifyBuild> | { matched: false; error: string };
  try {
    build = verifyBuild(bridge.configPath, target, properties ?? []);
  } catch (error) {
    build = { matched: false, error: (error as Error).message };
  }

  // Anything that was already on a chart or in the Strategies tab was created from the old assembly.
  const classes = new Set([basename(target, ".cs"), ...[...bytes.toString("utf8").matchAll(/\bclass\s+(\w+)\s*:/g)].map((m) => m[1]!)]);
  const [strategiesAfter, chartsAfter] = await Promise.all([
    bridge.request<Running[]>("GET", "/strategies"),
    bridge.request<Chart[]>("GET", "/charts"),
  ]);
  const hadStrategy = new Set(strategiesBefore.map((s) => s.id));
  const hadChart = new Set(chartsBefore.map((c) => c.id));
  const strategies = strategiesAfter
    .filter((s) => hadStrategy.has(s.id) && classes.has((s.type ?? "").split(".").pop() ?? ""))
    .map(({ id, type, account, instrument, state }) => ({ id, type, account, instrument, state }));
  const charts = chartsAfter
    .map((c) => ({ id: c.id, title: c.title, instrument: c.instrument,
      indicators: (c.indicators ?? []).filter((i) => classes.has(i.type ?? "")).map((i) => i.name ?? i.type) }))
    .filter((c) => hadChart.has(c.id) && c.indicators.length > 0);

  return {
    target, copied, sha256: sha256(bytes), previousSha256,
    installed: compiled.state === "succeeded" && compiled.reloaded === true && build.matched,
    compile: compiled, build,
    reloadNeeded: { strategies, charts },
    note:
      "installed means the compile succeeded, the bridge reloaded and the DLL and PDB match this source. It does not " +
      "mean the script was tested. reloadNeeded lists strategies and chart indicators of this class that were already " +
      "open before the compile and may still run the old build until reloaded (F5 on the chart, or disable and " +
      "re-enable the strategy); strategies placed on a chart are only seen if nt_strategies lists them.",
  };
}

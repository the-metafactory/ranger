import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RangerConfig, RangerMapConfig } from "../src/config.ts";
import { Journal, type SubstrateReading } from "../src/journal.ts";
import { defaultNodeSelector, nodePreflight } from "../src/node-dependency.ts";
import { activeRecovery, nodeRecoveryScope } from "../src/recovery.ts";
import { buildQuotaSubstrates } from "../src/substrate.ts";
import { selectForBuild, type SubstrateConfig } from "../src/substrate-policy.ts";
import { runNode } from "../src/worker.ts";
import { restoreEnv, rig, type Rig } from "./implement-rig.ts";

const NOW = new Date("2026-12-08T12:00:00Z");
const NO_PI: SubstrateConfig = { fiveHourMaxUsedPct: 70, sevenDayMaxUsedPct: 80, claudeProbeMaxAgeMin: 15, codexReadMaxAgeMin: 5, builds: ["claude", "codex"] };

function reading(substrate: SubstrateReading["substrate"], sevenDayUsedPct: number): SubstrateReading {
 return { substrate, readAt: NOW.toISOString(), fiveHourUsedPct: null, sevenDayUsedPct, fiveHourResetsAt: null, sevenDayResetsAt: null, resetsAt: null, capped: false, cappedUntil: null };
}

const openRouterConfig = (builds?: ("claude" | "codex" | "pi")[]) =>
 ({ substrates: { ...NO_PI, builds, pi: { provider: "openrouter", model: "m", reviewEvery: 0 } } }) as unknown as RangerConfig;

const quota = (substrate: "claude" | "codex" | "pi", usedPct: number) => async () => ({
 substrate, readAt: new Date(), capped: false, cappedUntil: null,
 windows: [{ kind: "five_hour" as const, usedPct, resetsAt: Math.floor(Date.now() / 1000) + 5 * 3600 }],
});

describe("substrates.builds without Pi", () => {
 test("Pi gets no build share even with the most credit headroom", () => {
  const readings = [reading("codex", 60), reading("pi", 0)];
  expect(selectForBuild({ readings, now: NOW, config: NO_PI, recentBuilds: { codex: 50 } })).toBe("codex");
 });

 test("with no eligible Claude or Codex quota the build waits instead of falling back to Pi", () => {
  expect(selectForBuild({ readings: [reading("claude", 95), reading("codex", 95), reading("pi", 0)], now: NOW, config: NO_PI })).toBeNull();
  expect(selectForBuild({ readings: [], now: NOW, config: NO_PI })).toBeNull();
 });

 test("leaving substrates.builds unset keeps Pi as the fallback", () => {
  const { builds: _builds, ...unset } = NO_PI;
  expect(selectForBuild({ readings: [], now: NOW, config: unset })).toBe("pi");
 });

 test("a build selection reads no OpenRouter credit once Pi is left out", () => {
  expect(buildQuotaSubstrates(openRouterConfig())).toEqual(["claude", "codex", "pi"]);
  expect(buildQuotaSubstrates(openRouterConfig(["claude", "codex"]))).toEqual(["claude", "codex"]);
 });

 test("the dispatch selector returns no substrate, and preflight pins none and probes no endpoint", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-build-substrates-"));
  const journal = new Journal(join(dir, "state.sqlite"));
  try {
   let piReads = 0;
   const config = openRouterConfig(["claude", "codex"]);
   const select = defaultNodeSelector(config, journal, {
    claude: quota("claude", 95), codex: quota("codex", 95), pi: async () => { piReads++; return quota("pi", 0)(); },
   });
   expect(await select({} as RangerMapConfig, "implement")).toBeNull();
   expect(piReads).toBe(0);
   const probed: string[] = [];
   const result = await nodePreflight({ config, map: {} as RangerMapConfig, lane: "implement", requiresModel: true, selector: select,
    probe: async (url) => { probed.push(url); return true; } });
   expect(result).toEqual({ checks: [] });
   expect(probed).toEqual([]);
  } finally {
   journal.close();
   rmSync(dir, { recursive: true, force: true });
  }
 });
});

describe("a node build with substrates.builds leaving Pi out and no quota", () => {
 const rigs: Rig[] = [];
 afterEach(() => {
  for (const r of rigs.splice(0)) rmSync(r.dir, { recursive: true, force: true });
  restoreEnv();
 });

 test("waits with a resume queued: no worker session, no recovery spent, no dead-man count", async () => {
  const r = await rig({}); rigs.push(r);
  r.ctx.config = { ...r.ctx.config, substrates: { ...r.ctx.config.substrates, builds: ["claude", "codex"] } };
  r.ctx.substrateReaders = { claude: quota("claude", 95), codex: quota("codex", 95) };
  let sessions = 0;
  r.ctx.worker = async () => { sessions++; return { code: 0, stdout: "", stderr: "" }; };
  const outcome = await runNode("20", r.ctx);
  expect(sessions).toBe(0);
  expect(outcome.status).toBe("failed");
  expect(outcome.detail).toContain("Build waiting for quota");
  expect(r.journal.listResumeQueue().map((q) => q.nodeId)).toEqual(["20"]);
  expect(activeRecovery(r.journal, nodeRecoveryScope("acme/widgets", "20"))).toBeNull();
  expect(r.journal.deadmanCount()).toBe(0);
 });
});

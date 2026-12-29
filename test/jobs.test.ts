import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import type { ExecutionRunFinishedEvent } from "@the-metafactory/myelin";
import { runJobEnqueue } from "../src/cli.ts";
import { ConfigError, loadConfig, type RangerConfig } from "../src/config.ts";
import type { RunOptions, RunResult } from "../src/exec.ts";
import { commandScript, failureReason, jobPass, jobPrompt, outputTail, runJob, JOB_RESULT_ENV, type SpawnJobArgs } from "../src/jobs.ts";
import { openJournal, type Journal } from "../src/journal.ts";
import { ledgerResultRef } from "../src/run-ledger.ts";

const GAME = "acme/seelite";
const dirs: string[] = [];
const journals: Journal[] = [];
afterEach(() => {
 for (const j of journals.splice(0)) j.close();
 for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SHORT = {
 name: "daily-short", skill: "daily-short", lane: "visual", wallClockMin: 90,
 cwd: "/tmp", substrates: ["claude"],
};

function rig(jobs: object[] = [SHORT], extra: Record<string, unknown> = {}) {
 const dir = mkdtempSync(join(tmpdir(), "ranger-jobs-"));
 dirs.push(dir);
 const configPath = join(dir, "ranger.yaml");
 const raw = {
  version: 1,
  // A probe tier puts the map on the visual lane.
  maps: [{ repo: GAME, root: 1, walk: "full", commands: { test: "bun test", probe: "npm run probe" } }],
  state: { journalPath: join(dir, "state.sqlite") },
  bus: { principal: "jc" },
  jobs,
  ...extra,
 };
 writeFileSync(configPath, stringify(raw));
 const config = loadConfig(configPath, {}).config;
 const journal = openJournal(config);
 journals.push(journal);
 const envelopes: ExecutionRunFinishedEvent[] = [];
 const ledger = { env: {}, publisher: async (e: ExecutionRunFinishedEvent) => { envelopes.push(e); } };
 return { dir, configPath, config, journal, envelopes, ledger };
}

/** A recording spawner for the tick's job pass. */
function spawner(pid: number | null = 4242) {
 const calls: SpawnJobArgs[] = [];
 return { calls, spawnJob: async (args: SpawnJobArgs) => { calls.push(args); return pid; } };
}

/** A fake substrate session: records the call, optionally writes a result, returns `result`. */
function session(result: Partial<RunResult> = {}, write?: string) {
 const calls: { bin: string; args: string[]; opts: RunOptions }[] = [];
 return {
  calls,
  runSession: async (bin: string, args: string[], opts: RunOptions): Promise<RunResult> => {
   calls.push({ bin, args, opts });
   opts.onSpawn?.(999_999);
   if (write !== undefined) writeFileSync(opts.env![JOB_RESULT_ENV] as string, `${write}\n`);
   return { code: 0, stdout: "", stderr: "", ...result };
  },
 };
}

/** Hold the visual lane with a running implement session on the game map. */
function holdVisual(journal: Journal) {
 journal.upsertWorker({ nodeId: "7", repo: GAME, root: 1, status: "running", lane: "implement", phase: "implement" });
}

async function startedRun(r: ReturnType<typeof rig>) {
 const { runId } = (JSON.parse(runJobEnqueue("daily-short", r.configPath).report) as { runId: number });
 // A live pid: the sweep must see a running supervisor.
 const s = spawner(process.pid);
 await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: s.spawnJob, ledger: r.ledger });
 return runId;
}

describe("node #301 — scheduled jobs", () => {
 test("ranger.yaml jobs: validated, unique names, defaults", () => {
  const r = rig([{ ...SHORT, substrates: undefined }]);
  expect(r.config.jobs?.[0]).toMatchObject({ name: "daily-short", prompt: "", substrates: ["claude", "codex", "pi"] });
  for (const bad of [[SHORT, SHORT], [{ ...SHORT, lane: "gpu" }], [{ ...SHORT, cwd: "relative" }], [{ ...SHORT, name: "Bad Name" }]]) {
   writeFileSync(r.configPath, stringify({ maps: [{ repo: GAME, root: 1 }], state: { journalPath: join(r.dir, "x.sqlite") }, jobs: bad }));
   expect(() => loadConfig(r.configPath, {})).toThrow(ConfigError);
  }
 });

 test("enqueue queues once; a second enqueue before the run starts is a no-op", () => {
  const r = rig();
  const first = runJobEnqueue("daily-short", r.configPath);
  const second = runJobEnqueue("daily-short", r.configPath);
  expect(first.exitCode).toBe(0);
  expect(second.exitCode).toBe(0);
  expect(JSON.parse(first.report)).toMatchObject({ name: "daily-short", lane: "visual", queued: true });
  expect(JSON.parse(second.report)).toMatchObject({ queued: false, runId: JSON.parse(first.report).runId });
  expect(r.journal.listJobRuns("queued")).toHaveLength(1);
 });

 test("an unknown job name exits non-zero and queues nothing", () => {
  const r = rig();
  const result = runJobEnqueue("nightly-thing", r.configPath);
  expect(result.exitCode).toBe(1);
  expect(result.report).toContain("no job named 'nightly-thing'");
  expect(r.journal.listJobRuns()).toHaveLength(0);
 });

 test("a queued visual job waits while a visual implement session holds the lane", async () => {
  const r = rig();
  runJobEnqueue("daily-short", r.configPath);
  holdVisual(r.journal);
  const s = spawner();
  const pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: s.spawnJob });
  expect(s.calls).toHaveLength(0);
  expect(pass.waiting[0].reason).toContain("held by #7");
  expect(r.journal.listJobRuns("queued")).toHaveLength(1);
 });

 test("a lane-none job starts while both lanes are held, and holds neither", async () => {
  const r = rig([{ ...SHORT, lane: "none" }]);
  runJobEnqueue("daily-short", r.configPath);
  holdVisual(r.journal);
  r.journal.upsertWorker({ nodeId: "8", repo: "acme/tools", root: 2, status: "running", lane: "implement", phase: "implement" });
  const s = spawner();
  const pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: s.spawnJob });
  expect(pass.waiting).toEqual([]);
  expect(pass.started).toEqual([{ runId: 1, name: "daily-short", lane: "none", pid: 4242 }]);
  r.journal.upsertWorker({ nodeId: "7", repo: GAME, root: 1, status: "released", lane: "implement", phase: "implement" });
  r.journal.upsertWorker({ nodeId: "8", repo: "acme/tools", root: 2, status: "released", lane: "implement", phase: "implement" });
  expect(r.journal.listJobRuns("running")).toHaveLength(1);
  expect(r.journal.laneHolder("visual")).toBeNull();
  expect(r.journal.laneHolder("headless")).toBeNull();
 });

 test("a lane-none job still waits while the dead-man switch is paused", async () => {
  const r = rig([{ ...SHORT, lane: "none" }]);
  runJobEnqueue("daily-short", r.configPath);
  r.journal.setPaused(true);
  const s = spawner();
  const pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: s.spawnJob });
  expect(s.calls).toHaveLength(0);
  expect(pass.waiting[0].reason).toBe("dead-man paused");
 });

 test("a running visual job holds the lane against implement sessions, and never runs beside one", async () => {
  const r = rig();
  const runId = await startedRun(r);
  expect(r.journal.getJobRun(runId)).toMatchObject({ status: "running", pid: process.pid });
  const holder = r.journal.laneHolder("visual");
  expect(holder).toMatchObject({ job: "daily-short", nodeId: "job:daily-short" });
  // The headless lane stays free.
  expect(r.journal.laneHolder("headless")).toBeNull();
  // A second run queued now waits on the first.
  runJobEnqueue("daily-short", r.configPath);
  const pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner().spawnJob });
  expect(pass.waiting[0].reason).toContain("held by job daily-short");
 });

 test("a lane a claim took this tick is not given to a job", async () => {
  const r = rig();
  runJobEnqueue("daily-short", r.configPath);
  const s = spawner();
  const pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: s.spawnJob, takenLanes: new Set(["visual"]) });
  expect(s.calls).toHaveLength(0);
  expect(pass.waiting[0].reason).toContain("taken this tick");
 });

 test("paused or out of spawn budget: the job waits", async () => {
  const capped = rig([SHORT], { workers: { spawnCapPerDay: 1 } });
  capped.journal.recordSpawn();
  runJobEnqueue("daily-short", capped.configPath);
  let pass = await jobPass({ config: capped.config, configPath: capped.configPath, journal: capped.journal, spawnJob: spawner().spawnJob });
  expect(pass.waiting[0].reason).toBe("daily spawn cap reached");

  const r = rig();
  runJobEnqueue("daily-short", r.configPath);
  r.journal.setPaused(true);
  pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner().spawnJob });
  expect(pass.waiting[0].reason).toBe("dead-man paused");
 });

 test("a drained visual lane still starts its queued job", async () => {
  const r = rig();
  runJobEnqueue("daily-short", r.configPath);
  r.journal.setVisualLaneDrained(true);
  const s = spawner();
  const pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: s.spawnJob });
  expect(pass.waiting).toEqual([]);
  expect(pass.started).toEqual([{ runId: 1, name: "daily-short", lane: "visual", pid: 4242 }]);
  expect(s.calls).toHaveLength(1);
 });

 test("a free lane: the tick spawns the job's supervisor and counts the spawn", async () => {
  const r = rig();
  runJobEnqueue("daily-short", r.configPath);
  const s = spawner();
  const pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: s.spawnJob });
  expect(pass.started).toEqual([{ runId: 1, name: "daily-short", lane: "visual", pid: 4242 }]);
  expect(s.calls[0]).toMatchObject({ runId: 1, configPath: r.configPath });
  expect(r.journal.spawnsToday()).toBe(1);
 });

 test("the supervisor runs the skill through claude -p in the job's cwd, without ranger's secrets", async () => {
  const r = rig();
  const runId = await startedRun(r);
  const s = session({}, "soma:outputs/G6/2026-10-15.md");
  process.env.RANGER_DISCORD_TOKEN = "secret";
  try {
   const outcome = await runJob(runId, { config: r.config, journal: r.journal, runSession: s.runSession, substrateReaders: {
    claude: async () => { throw new Error("no read"); }, codex: async () => { throw new Error("no read"); },
   }, ledger: r.ledger });
   expect(outcome).toMatchObject({ status: "succeeded", substrate: "claude", result: "soma:outputs/G6/2026-10-15.md" });
  } finally {
   delete process.env.RANGER_DISCORD_TOKEN;
  }
  const call = s.calls[0];
  expect([call.bin, ...call.args]).toEqual(["claude", "-p", "--model", "claude-sonnet-5-5", "--output-format", "stream-json", "--verbose", "/daily-short"]);
  expect(call.opts).toMatchObject({ cwd: "/tmp", timeoutMs: 90 * 60_000, processGroup: true });
  expect(call.opts.nice).toBeUndefined();
  expect(call.opts.env?.RANGER_DISCORD_TOKEN).toBeUndefined();
  expect(call.opts.env?.RANGER_JOURNAL_PATH).not.toBe(r.config.state.journalPath);
  expect(r.journal.getJobRun(runId)).toMatchObject({ status: "succeeded", pgid: null, substrate: "claude" });
  // The lane is free again.
  expect(r.journal.laneHolder("visual")).toBeNull();
 });

 test("a finished run emits exactly one envelope: the job name as ran.ref, its outcome and result_ref", async () => {
  const r = rig();
  const runId = await startedRun(r);
  await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude",
   runSession: session({}, "soma:outputs/G6/2026-10-15.md").runSession, ledger: r.ledger });
  expect(r.envelopes).toHaveLength(1);
  const payload = r.envelopes[0].input.payload;
  expect(payload).toMatchObject({ producer: "ranger", ran: { kind: "job", ref: "daily-short" }, outcome: "succeeded",
   result_ref: "soma:outputs/G6/2026-10-15.md" });
  expect(payload.detail_ref).toContain("logs/jobs/daily-short-1.log");
 });

 test("a result that is not a soma: ref stays in the journal and off the envelope", async () => {
  const r = rig();
  const runId = await startedRun(r);
  await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude",
   runSession: session({}, "https://youtube.com/shorts/C67Fj9RkhRI").runSession, ledger: r.ledger });
  expect(r.envelopes[0].input.payload).not.toHaveProperty("result_ref");
  expect(r.journal.getJobRun(runId)?.result).toBe("https://youtube.com/shorts/C67Fj9RkhRI");
 });

 test("past wallClockMin the run stays queued with bounded retry and no finished envelope", async () => {
  const r = rig();
  const runId = await startedRun(r);
  const outcome = await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude",
   runSession: session({ code: -1, timedOut: true }, "soma:outputs/x.md").runSession, ledger: r.ledger });
  expect(outcome.status).toBe("deferred");
  expect(outcome.reason).toContain("next retry");
  expect(r.journal.getJobRun(runId)).toMatchObject({ status: "queued", reportedAt: null });
  expect(r.envelopes).toHaveLength(0);
 });

 test("claudeSession: the session starts on project settings and the job's file, with the prompt still last", async () => {
  const r = rig([{ ...SHORT, claudeSession: { settings: "/tmp/job.settings.json" } }]);
  const runId = await startedRun(r);
  const s = session({}, "soma:outputs/G6/2026-10-15.md");
  await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude", runSession: s.runSession, ledger: r.ledger });
  expect(s.calls[0].args.slice(-5)).toEqual(["--setting-sources", "project", "--settings", "/tmp/job.settings.json", "/daily-short"]);
 });

 test("requireResult: a clean exit with no result fails as no result; with a result it succeeds", async () => {
  const r = rig([{ ...SHORT, requireResult: true }]);
  const runId = await startedRun(r);
  const outcome = await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude", runSession: session().runSession, ledger: r.ledger });
  expect(outcome).toMatchObject({ status: "failed", reason: "no result", result: null });
  expect(r.journal.getJobRun(runId)).toMatchObject({ status: "failed", reason: "no result" });
  expect(r.envelopes).toHaveLength(1);
  expect(r.envelopes[0].input.payload).toMatchObject({ outcome: "failed" });

  const s = rig([{ ...SHORT, requireResult: true }]);
  const okId = await startedRun(s);
  const ok = await runJob(okId, { config: s.config, journal: s.journal, substrate: "claude",
   runSession: session({}, "soma:outputs/G6/2026-10-15.md").runSession, ledger: s.ledger });
  expect(ok).toMatchObject({ status: "succeeded", result: "soma:outputs/G6/2026-10-15.md" });
 });

 test("a job with a host runs over ssh, takes its result from the marked line, and logs no session output here", async () => {
  const r = rig([{ ...SHORT, host: "macjcf.local", requireResult: true }]);
  const runId = await startedRun(r);
  const s = session({ stdout: "remote log: macjcf:/Users/x/.local/state/ranger-jobs/daily-short-1.log\nRANGER_JOB_RESULT soma:outputs/G8-2026-w47.md\n" });
  const outcome = await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude", runSession: s.runSession, ledger: r.ledger });
  expect(outcome).toMatchObject({ status: "succeeded", result: "soma:outputs/G8-2026-w47.md" });
  const call = s.calls[0];
  expect([call.bin, ...call.args.slice(0, 5)]).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "macjcf.local"]);
  expect(call.args.at(-1)).toStartWith("/bin/bash -c ");
  expect(call.args.at(-1)).toContain("/tmp");
  expect(call.opts.cwd).not.toBe("/tmp");
  expect(call.opts.timeoutMs).toBe((90 + 2) * 60_000);
  const log = readFileSync(outcome.log!, "utf8");
  expect(log).toContain("remote log: macjcf:");
  expect(r.envelopes[0].input.payload).toMatchObject({ outcome: "succeeded" });
 });

 test("a job that pins a pi model runs that model, never the host's pi provider, and in the login session when asked", async () => {
  const r = rig([{ ...SHORT, substrates: ["pi"], host: "macjcf.local", hostSession: "login", pi: { provider: "spark", model: "longctx-think" } }],
   { substrates: { pi: { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1017", reachable: "https://openrouter.ai/api/v1/models" } } });
  const runId = await startedRun(r);
  const s = session({ stdout: "remote log: macjcf:/x.log\nRANGER_JOB_RESULT soma:outputs/G8-2026-w46.md\n" });
  const probed: string[] = [];
  const outcome = await runJob(runId, { config: r.config, journal: r.journal, substrate: "pi", runSession: s.runSession, ledger: r.ledger,
   endpointProbe: async (url: string) => { probed.push(url); return true; } });
  expect(outcome).toMatchObject({ status: "succeeded", substrate: "pi", result: "soma:outputs/G8-2026-w46.md" });
  const script = s.calls[0].args.at(-1)!.replaceAll("'\\''", "'");
  expect(script).toContain("'pi' '-p' '--provider' 'spark' '--model' 'longctx-think'");
  expect(script).not.toContain("openrouter");
  expect(script).not.toContain("deepseek");
  expect(script).toContain("/bin/launchctl submit -l");
  expect(probed).not.toContain("https://openrouter.ai/api/v1/models");
 });

 test("a job that pins Pi still runs Pi when substrates.builds leaves Pi out of node builds", async () => {
  const r = rig([{ ...SHORT, substrates: ["pi"], host: "macjcf.local", pi: { provider: "spark", model: "longctx-think" } }],
   { substrates: { builds: ["claude", "codex"], pi: { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1017" } } });
  const runId = await startedRun(r);
  const s = session({ stdout: "remote log: macjcf:/x.log\n" });
  const unavailable = () => Promise.reject(new Error("no quota read"));
  const outcome = await runJob(runId, { config: r.config, journal: r.journal, runSession: s.runSession, ledger: r.ledger,
   substrateReaders: { claude: unavailable, codex: unavailable }, endpointProbe: async () => true });
  expect(outcome).toMatchObject({ status: "succeeded", substrate: "pi" });
  expect(s.calls[0].args.at(-1)!.replaceAll("'\\''", "'")).toContain("'pi' '-p' '--provider' 'spark' '--model' 'longctx-think'");
 });

 test("without requireResult a clean exit with no result still succeeds", async () => {
  const r = rig();
  const runId = await startedRun(r);
  await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude", runSession: session().runSession, ledger: r.ledger });
  expect(r.journal.getJobRun(runId)).toMatchObject({ status: "succeeded", reason: null, result: null });
 });

 test("a non-zero exit fails the run with its exit code", async () => {
  const r = rig();
  const runId = await startedRun(r);
  await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude", runSession: session({ code: 3 }).runSession, ledger: r.ledger });
  expect(r.journal.getJobRun(runId)).toMatchObject({ status: "failed", reason: expect.stringContaining("job-session exited 3") });
 });

 test("a dead supervisor queues bounded recovery, reports no terminal outcome, and frees the lane", async () => {
  const r = rig();
  const runId = await startedRun(r);
  r.journal.updateJobRun(runId, "running", { pid: 2_147_483_000 });
  const pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner().spawnJob, ledger: r.ledger });
  expect(pass.failed).toEqual([]);
  expect(pass.waiting[0]?.reason).toContain("job supervisor crashed");
  expect(r.journal.laneHolder("visual")).toBeNull();
  expect(r.envelopes).toHaveLength(0);
  // A late supervisor finishing the same run reports nothing more.
  r.envelopes.length = 0;
  const late = await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude", runSession: session().runSession, ledger: r.ledger });
  expect(late.status).toBe("refused");
  expect(r.envelopes).toHaveLength(0);
 });

 test("an abandoned reservation queues bounded spawn recovery and frees the lane", async () => {
  const r = rig();
  const { runId } = JSON.parse(runJobEnqueue("daily-short", r.configPath).report) as { runId: number };
  // The tick reserved the lane, then died before the spawn recorded a pid.
  r.journal.updateJobRun(runId, "queued", { status: "running", startedAt: new Date().toISOString() });
  expect(r.journal.laneHolder("visual")).not.toBeNull();
  const pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner().spawnJob, ledger: r.ledger });
  expect(pass.failed).toEqual([]);
  expect(pass.waiting[0]?.reason).toContain("abandoned supervisor reservation");
  expect(r.journal.laneHolder("visual")).toBeNull();
  expect(r.envelopes).toHaveLength(0);
  expect(r.journal.getJobRun(runId)?.reportedAt).toBeNull();
 });

 test("a finished run its supervisor never reported is reported once by the sweep, after the supervisor is gone", async () => {
  const r = rig();
  const runId = await startedRun(r);
  // The supervisor committed the terminal status, then died before its emit.
  r.journal.updateJobRun(runId, "running", { status: "succeeded", finishedAt: new Date().toISOString(), result: "soma:outputs/G6-2026-10-15.md" });
  let pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner().spawnJob, ledger: r.ledger });
  // Its pid (this process) is alive: the report is still the supervisor's.
  expect(r.envelopes).toHaveLength(0);
  r.journal.updateJobRun(runId, "succeeded", { pid: 2_147_483_000 });
  pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner().spawnJob, ledger: r.ledger });
  expect(pass.errors).toEqual([]);
  expect(r.envelopes).toHaveLength(1);
  expect(r.envelopes[0].input.payload).toMatchObject({ ran: { ref: "daily-short" }, outcome: "succeeded", result_ref: "soma:outputs/G6-2026-10-15.md" });
  await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner().spawnJob, ledger: r.ledger });
  expect(r.envelopes).toHaveLength(1);
 });

 test("a second supervisor for a run another live process supervises is refused, and starts no session", async () => {
  const r = rig();
  const runId = await startedRun(r);
  // The tick recorded a different, live supervisor (this test runner's parent).
  r.journal.updateJobRun(runId, "running", { pid: process.ppid });
  const s = session();
  const outcome = await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude", runSession: s.runSession, ledger: r.ledger });
  expect(outcome).toMatchObject({ status: "refused" });
  expect(s.calls).toHaveLength(0);
  expect(r.journal.getJobRun(runId)).toMatchObject({ status: "running", pid: process.ppid });
 });

 test("an envelope repeated after a crash carries the run's own run_id", async () => {
  const r = rig();
  const runId = await startedRun(r);
  await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude", runSession: session().runSession, ledger: r.ledger });
  const uuid = r.journal.getJobRun(runId)!.runUuid;
  // The supervisor emitted, then died before marking the run reported.
  r.journal.updateJobRun(runId, "succeeded", { reportedAt: null, pid: 2_147_483_000 });
  await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner().spawnJob, ledger: r.ledger });
  expect(r.envelopes.map(e => e.input.payload.run_id)).toEqual([uuid, uuid]);
 });

 test("a completed run is marked reported", async () => {
  const r = rig();
  const runId = await startedRun(r);
  await runJob(runId, { config: r.config, journal: r.journal, substrate: "claude", runSession: session().runSession, ledger: r.ledger });
  expect(r.journal.getJobRun(runId)?.reportedAt).not.toBeNull();
  expect(r.envelopes).toHaveLength(1);
 });

 test("a quota pick outside the job's substrates falls back to its first", async () => {
  const r = rig();
  const runId = await startedRun(r);
  const s = session();
  // Both strong readings fail: the policy picks pi, which the job does not allow.
  await runJob(runId, { config: r.config as RangerConfig, journal: r.journal, runSession: s.runSession, ledger: r.ledger,
   substrateReaders: { claude: async () => { throw new Error("x"); }, codex: async () => { throw new Error("x"); } } });
  expect(s.calls[0].bin).toBe("claude");
 });

 test("prompts and result refs", () => {
  expect(jobPrompt({ skill: "daily-short", prompt: "" }, "claude")).toBe("/daily-short");
  expect(jobPrompt({ skill: "weekly", prompt: "for G5" }, "codex")).toBe("Use the weekly skill. for G5");
  expect(ledgerResultRef("soma:outputs/a.md", "succeeded")).toBe("soma:outputs/a.md");
  for (const bad of ["https://x", "soma:/abs", "soma:a/../b", "soma:", "soma:a b"]) expect(ledgerResultRef(bad, "succeeded")).toBeUndefined();
  expect(ledgerResultRef("soma:outputs/a.md", "failed")).toBeUndefined();
 });

const { skill: _skill, substrates: _substrates, ...SHORT_BASE } = SHORT;
const commandJob = (command: string, extra: object = {}) => ({ ...SHORT_BASE, command, ...extra });

describe("O19 — a command job runs without a model session", () => {
 test("a job names exactly one of skill or command, and a command job takes no session options", () => {
  expect(() => rig([commandJob("bun run.ts send")])).not.toThrow();
  expect(() => rig([{ ...SHORT, command: "bun run.ts send" }])).toThrow(ConfigError);
  expect(() => rig([SHORT_BASE])).toThrow("a job names exactly one of skill or command");
  expect(() => rig([commandJob("x", { host: "macjcf.local" })])).toThrow("a command job runs here without a session");
  expect(() => rig([commandJob("x", { claudeSession: { settings: "/tmp/s.json" } })])).toThrow(ConfigError);
  expect(() => rig([commandJob("x", { prompt: "do it" })])).toThrow("no studio, host, pi, claudeSession or prompt");
 });

 test("the supervisor runs the command through /bin/sh in the job's cwd, on the wall clock, with no substrate", async () => {
  const r = rig([commandJob("bun run.ts send")]);
  const runId = await startedRun(r);
  const s = session({}, "seelite daily probes: green at 12345678");
  const outcome = await runJob(runId, { config: r.config, journal: r.journal, runSession: s.runSession, ledger: r.ledger });
  expect(outcome).toMatchObject({ status: "succeeded", result: "seelite daily probes: green at 12345678" });
  expect(outcome.substrate).toBeUndefined();
  const call = s.calls[0];
  expect([call.bin, ...call.args]).toEqual(["/bin/sh", "-c", "bun run.ts send\nexit $?"]);
  expect(call.opts).toMatchObject({ cwd: "/tmp", timeoutMs: 90 * 60_000, processGroup: true });
  expect(call.opts.env?.[JOB_RESULT_ENV]).toBeString();
  expect(r.journal.getJobRun(runId)).toMatchObject({ status: "succeeded", substrate: null, pgid: null });
  expect(r.journal.laneHolder("visual")).toBeNull();
  expect(r.envelopes[0].input.payload).toMatchObject({ outcome: "succeeded" });
 });

 test("a non-zero exit fails the run with the command's result line as the reason", async () => {
  const r = rig([commandJob("bun run.ts send")]);
  const runId = await startedRun(r);
  const line = "seelite daily probes: NOT FINISHED at 12345678, the time budget ran out; reds so far: probe-a.mjs";
  const outcome = await runJob(runId, { config: r.config, journal: r.journal, runSession: session({ code: 2 }, line).runSession, ledger: r.ledger });
  expect(outcome).toMatchObject({ status: "failed", reason: `exit 2: ${line}`, result: line });
  expect(r.journal.getJobRun(runId)).toMatchObject({ status: "failed", reason: `exit 2: ${line}`, result: line });
  expect(r.envelopes[0].input.payload).toMatchObject({ outcome: "failed" });
 });

 test("a failure with no result line carries the tail of the output", async () => {
  const r = rig([commandJob("bun run.ts send")]);
  const runId = await startedRun(r);
  const outcome = await runJob(runId, { config: r.config, journal: r.journal,
   runSession: session({ code: 1, stdout: "x".repeat(1000), stderr: "error: boom" }).runSession, ledger: r.ledger });
  expect(outcome.status).toBe("failed");
  expect(outcome.reason).toStartWith("exit 1: …");
  expect(outcome.reason).toEndWith("error: boom");
  expect(outcome.reason!.length).toBeLessThan(320);
 });

 test("a command killed at the wall clock fails as budget and is not retried", async () => {
  const r = rig([commandJob("bun run.ts send")]);
  const runId = await startedRun(r);
  const outcome = await runJob(runId, { config: r.config, journal: r.journal,
   runSession: session({ code: -1, timedOut: true, stdout: "suite running" }).runSession, ledger: r.ledger });
  expect(outcome).toMatchObject({ status: "failed", reason: "budget: suite running" });
  expect(r.journal.getJobRun(runId)).toMatchObject({ status: "failed" });
  expect(r.envelopes).toHaveLength(1);
 });

 test("requireResult: a clean exit with no result fails as no result", async () => {
  const r = rig([commandJob("true", { requireResult: true })]);
  const runId = await startedRun(r);
  expect(await runJob(runId, { config: r.config, journal: r.journal, runSession: session().runSession, ledger: r.ledger }))
   .toMatchObject({ status: "failed", reason: "no result" });
 });

 test("end to end: a real command writes its result line and its exit code fails the run", async () => {
  const r = rig([commandJob(`printf 'NOT FINISHED, reds so far: probe-a.mjs\\n' > "$${JOB_RESULT_ENV}"; echo working; exit 2`, { wallClockMin: 1 })]);
  const runId = await startedRun(r);
  const outcome = await runJob(runId, { config: r.config, journal: r.journal, ledger: r.ledger });
  expect(outcome).toMatchObject({ status: "failed", reason: "exit 2: NOT FINISHED, reds so far: probe-a.mjs", result: "NOT FINISHED, reds so far: probe-a.mjs" });
  expect(r.journal.getJobRun(runId)).toMatchObject({ status: "failed", result: "NOT FINISHED, reds so far: probe-a.mjs" });
  expect(readFileSync(outcome.log!, "utf8")).toContain("on command — exit 2");
 });

 test("the shell stays the group's parent, so a crashed run's group is found by the command's text", async () => {
  const child = Bun.spawn(["/bin/sh", "-c", commandScript("sleep 5")]);
  await Bun.sleep(300);
  const ps = Bun.spawnSync(["ps", "-ww", "-o", "command=", "-p", String(child.pid)]).stdout.toString();
  child.kill();
  expect(ps).toContain("sleep 5");
 });

 test("failureReason names budget, exit and no result, with an optional detail", () => {
  expect(failureReason({ code: 0 }, null, false)).toBeUndefined();
  expect(failureReason({ code: 0 }, null, true)).toBe("no result");
  expect(failureReason({ code: 3 }, "r", true)).toBe("exit 3");
  expect(failureReason({ code: 3 }, "r", true, "r")).toBe("exit 3: r");
  expect(failureReason({ code: -1, timedOut: true }, null, false, "tail")).toBe("budget: tail");
 });

 test("outputTail keeps short output whole", () => {
  expect(outputTail({ code: 1, stdout: "a", stderr: "b" })).toBe("a\nb");
 });
});

describe("node #506 — job slots beside implement workers", () => {
 const TOOL = "acme/tool";
 const HEADLESS = { ...SHORT, name: "nightly-head", skill: "nightly-head", lane: "headless" };
 const headlessRig = (extra: Record<string, unknown> = {}) => rig([HEADLESS, SHORT], {
  maps: [
   { repo: GAME, root: 1, walk: "full", commands: { test: "bun test", probe: "npm run probe" } },
   { repo: TOOL, root: 1, walk: "full", commands: { test: "bun test" } },
  ],
  ...extra,
 });
 const holdHeadless = (journal: Journal) => journal.upsertWorker({ nodeId: "8", repo: TOOL, root: 1, status: "running", lane: "implement", phase: "implement" });

 test("a headless implement worker does not block a queued headless job", async () => {
  const r = headlessRig();
  holdHeadless(r.journal);
  runJobEnqueue("nightly-head", r.configPath);
  const s = spawner();
  await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: s.spawnJob });
  expect(s.calls).toHaveLength(1);
 });

 test("a headless lane a worker took this tick does not block a headless job", async () => {
  const r = headlessRig();
  runJobEnqueue("nightly-head", r.configPath);
  const s = spawner();
  const taken = new Set<"headless">(["headless"]);
  await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: s.spawnJob, takenLanes: taken });
  expect(s.calls).toHaveLength(1);
 });

 test("a headless job started this tick leaves the worker reservation untouched", async () => {
  const r = headlessRig();
  runJobEnqueue("nightly-head", r.configPath);
  const taken = new Set<"headless">();
  await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner(process.pid).spawnJob, takenLanes: taken });
  expect(taken.size).toBe(0);
 });

 test("a running headless job does not block a headless implement claim", async () => {
  const r = headlessRig();
  runJobEnqueue("nightly-head", r.configPath);
  await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner(process.pid).spawnJob });
  expect(r.journal.laneHolder("headless")).toBeNull();
  expect(r.journal.laneHolder("headless", undefined, undefined, "job")?.job).toBe("nightly-head");
 });

 test("jobSlots caps running jobs on a lane", async () => {
  const r = headlessRig({ workers: { jobSlots: { headless: 2 } } });
  runJobEnqueue("nightly-head", r.configPath);
  await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner(process.pid).spawnJob });
  expect(r.journal.laneHolder("headless", undefined, undefined, "job")).toBeNull();
  const second = r.journal.enqueueJobRun("nightly-head", "headless", new Date(), { n: "2" }).run;
  r.journal.updateJobRun(second.id, "queued", { status: "running" });
  expect(r.journal.laneHolder("headless", undefined, undefined, "job")).not.toBeNull();
 });

 test("a visual job waits for a visual worker whatever jobSlots.visual says", async () => {
  const r = headlessRig({ workers: { jobSlots: { visual: 3 } } });
  holdVisual(r.journal);
  runJobEnqueue("daily-short", r.configPath);
  const s = spawner();
  const pass = await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: s.spawnJob });
  expect(s.calls).toHaveLength(0);
  expect(pass.waiting[0].reason).toContain("held by #7");
 });

 test("a running visual job blocks a visual implement claim", async () => {
  const r = headlessRig();
  await startedRun(r);
  expect(r.journal.laneHolder("visual")?.job).toBe("daily-short");
 });

 test("occupancy counts workers and jobs apart", async () => {
  const r = headlessRig();
  holdHeadless(r.journal);
  runJobEnqueue("nightly-head", r.configPath);
  await jobPass({ config: r.config, configPath: r.configPath, journal: r.journal, spawnJob: spawner(process.pid).spawnJob });
  const o = r.journal.laneOccupants("headless");
  expect([o.workers.length, o.jobs.length]).toEqual([1, 1]);
 });
});

});

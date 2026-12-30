import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "./planning-fixture.ts";
import { digest } from "../src/planning.ts";
import { stringify } from "yaml";
import { Journal } from "../src/journal.ts";
import { recordThrottle } from "../src/budget.ts";
import { rig, restoreEnv } from "./implement-rig.ts";
import { runNode } from "../src/worker.ts";
import { SageLensFailure } from "../src/review.ts";
import { runMergeDesk } from "../src/merge-desk.ts";
import { processResumeQueue } from "../src/resume.ts";
import { sweepMap } from "../src/sweep.ts";
import { activeRecovery, recordRecovery, nodeRecoveryScope } from "../src/recovery.ts";
import { releaseWatchKey } from "../src/release.ts";
import { fakeDiscord, fixturesBin, GIT_ENV, gitIn, runCli } from "./support.ts";

const REPO = "acme/widgets";
const TICKS = 12;
const SETTLED_BY = 6;

let dir: string;
let discord: ReturnType<typeof fakeDiscord>;

beforeEach(() => {
 dir = mkdtempSync(join(tmpdir(), "ranger-no-endless-wait-"));
 discord = fakeDiscord();
});
afterEach(() => {
 discord.stop();
 rmSync(dir, { recursive: true, force: true });
});

interface Host { config: string; env: NodeJS.ProcessEnv; journal: () => Journal; node: (id: string) => void }

function host(env: NodeJS.ProcessEnv = {}, planning?: { file: string; sha256: string }): Host {
 const data = join(dir, "soma");
 mkdirSync(data);
 writeFileSync(join(data, "acme__widgets-frontier.json"), JSON.stringify({ repo: REPO, root: "1", frontier: [] }));
 const state = join(dir, "graph.json");
 writeFileSync(state, JSON.stringify({ nodes: {}, decisions: [] }));
 const journalPath = join(dir, "journal.sqlite");
 const config = join(dir, "ranger.yaml");
 writeFileSync(config, stringify({
  version: 1,
  maps: [{ planning, repo: REPO, root: 1, walk: "full", commands: { test: "bun test" }, discord: { tokenEnv: "RANGER_DISCORD_TOKEN", channelId: "1" } }],
  auth: { defaultWriteTokenEnv: "RANGER_WRITE_TEST", readOnlyTokens: { "acme/*": "RANGER_RO_TEST" } },
  bot: { identity: "ivy-bot" },
  state: { journalPath },
  workers: { spawnCapPerDay: 10, niceness: 0 },
 }));
 return {
  config,
  journal: () => new Journal(journalPath),
  node: (id) => writeFileSync(join(data, `acme__widgets-node-${id}.json`), JSON.stringify({
   repo: REPO, ref: { id }, node: { id, title: `Build ${id}`, kind: "task", autonomy: "auto" },
   status: "open", assignees: ["ivy-bot"], blockedBy: [], author: "alice", typed: true, url: "",
  })),
  env: {
   ...process.env, ...GIT_ENV,
   PATH: `${fixturesBin}:${process.env.PATH ?? ""}`,
   FAKE_SOMA_DIR: data, FAKE_SOMA_STATE: state,
   RANGER_DISCORD_API_BASE: `http://127.0.0.1:${discord.port}`,
   RANGER_DISCORD_ALLOW_TEST_OVERRIDE: "1", RANGER_DISCORD_MIN_INTERVAL_MS: "5",
   RANGER_DISCORD_TOKEN: "fake-bot-token",
   RANGER_WRITE_TEST: "ghp_write", RANGER_RO_TEST: "ghp_ro", RANGER_NO_SPAWN: "1",
   ...env,
  },
 };
}

type Snapshot = Map<string, string[]>;

function eventsByNode(h: Host): Snapshot {
 const journal = h.journal();
 try {
  const byNode: Snapshot = new Map();
  for (const event of journal.listEvents(REPO, Number.MAX_SAFE_INTEGER).reverse()) {
   if (event.nodeId === null) continue;
   byNode.set(event.nodeId, [...(byNode.get(event.nodeId) ?? []), `${event.kind}: ${event.detail ?? ""}`]);
  }
  return byNode;
 } finally {
  journal.close();
 }
}

async function soak(h: Host): Promise<Snapshot[]> {
 const snapshots: Snapshot[] = [];
 for (let tick = 0; tick < TICKS; tick++) {
  await runCli(["tick", "-c", h.config], h.env);
  snapshots.push(eventsByNode(h));
 }
 return snapshots;
}

function stillWaking(snapshots: Snapshot[]): Record<string, string[]> {
 const settled = snapshots[SETTLED_BY - 1];
 const waking: Record<string, string[]> = {};
 for (const [nodeId, events] of snapshots[snapshots.length - 1]) {
  const before = settled.get(nodeId)?.length ?? 0;
  if (events.length > before) waking[nodeId] = events.slice(before);
 }
 return waking;
}

const said = (snapshot: Snapshot, nodeId: string, text: string) => snapshot.get(nodeId)?.some((e) => e.includes(text)) ?? false;

describe("a node stuck on a failure that never clears goes quiet within a bounded number of ticks", () => {
 test("Sage lenses that repeatedly fail to run park after one retry and stay quiet", async () => {
  const r = await rig({});
  let calls = 0;
  r.ctx.reviewer = async (repo, pr) => {
   calls++;
   throw new SageLensFailure((await r.github.getPr(repo, pr)).headSha, [{ lens: "CodeQuality", failure: "codex substrate timed out after 600000ms" }]);
  };
  try {
   const outcome = await runNode("20", r.ctx);
   expect(outcome.status).toBe("parked");
   expect(outcome.detail).toContain("CodeQuality did not run twice");
   const before = r.journal.listNodeEvents(REPO, "20");
   for (let tick = 0; tick < TICKS; tick++) {
    await sweepMap({ ...r.ctx, phase: "recovery", respawn: () => { throw new Error("parked review must not respawn"); } });
    await runMergeDesk({ ...r.ctx, github: r.github, spawn: () => { throw new Error("parked review must not spawn"); } });
   }
   expect(calls).toBe(2);
   expect(r.journal.listNodeEvents(REPO, "20")).toEqual(before);
   expect(r.journal.listResumeQueue()).toEqual([]);
   expect(activeRecovery(r.journal, nodeRecoveryScope(REPO, "20"))).toBeNull();
  } finally {
   r.journal.close();
   rmSync(r.dir, { recursive: true, force: true });
   restoreEnv();
  }
 }, 60_000);

 test.each(["throttled", "recovery"] as const)("a queued resume with an unchanged %s hold journals it once", async hold => {
  const h = host();
  h.node("40");
  const journal = h.journal();
  journal.upsertWorker({ repo: REPO, root: 1, nodeId: "40", status: "parked", lane: "implement", phase: "review", pid: null });
  journal.enqueueResume({ nodeId: "40", repo: REPO, root: 1, lane: "headless" });
  if (hold === "throttled") {
   recordThrottle(journal, "RANGER_RO_TEST", { cooldownMs: 3_600_000 }, new Date(), { reason: () => "GitHub rate limit" });
  } else {
   recordRecovery(journal, nodeRecoveryScope(REPO, "40"), {
    kind: "unknown", operation: "review", evidence: "review state unknown", action: "inspect review",
   });
  }
  journal.close();
  const snapshots = await soak(h);
  expect(stillWaking(snapshots)).toEqual({});
  const holds = snapshots.at(-1)?.get("40")?.filter(e => e.includes(`queued resume #40 ${hold === "throttled" ? "holds the headless implement lane" : "waits"}: `));
  expect(holds).toHaveLength(1);
  expect(holds?.[0]).toContain(hold === "throttled" ? "GitHub rate limit" : "inspect review");
  const after = h.journal();
  try {
   expect(after.getResume(REPO, "40")).not.toBeNull();
   expect(after.spawnsToday()).toBe(0);
  } finally { after.close(); }
 }, 120_000);

 test("a worker row whose graph node can never be read parks (#504)", async () => {
  const h = host();
  const journal = h.journal();
  journal.upsertWorker({ repo: REPO, root: 1, nodeId: "20", status: "failed", worktree: null, prNumber: 7,
   outcome: "worker supervisor died; resume-node --reset-recovery after intervention" });
  journal.close();

  const snapshots = await soak(h);

  expect(stillWaking(snapshots)).toEqual({});
  expect(said(snapshots[SETTLED_BY - 1], "20", "closure sweep parked")).toBe(true);
 }, 120_000);

 test("a node parked for an upstream release whose tag can never be read waits without a word per tick", async () => {
  const h = host();
  h.node("40");
  const journal = h.journal();
  journal.upsertWorker({ repo: REPO, root: 1, nodeId: "40", status: "parked", lane: "implement", phase: "implement", pid: null, finishedAt: "2026-10-06T00:00:00Z" });
  const generation = journal.getWorker("40", REPO)?.generation ?? 0;
  journal.setHealth(releaseWatchKey(REPO, "40"), JSON.stringify({ upstream: "acme/sdk", tag: "v1.0.0", generation }));
  journal.close();

  const snapshots = await soak(h);

  expect(stillWaking(snapshots)).toEqual({});
  const after = h.journal();
  try {
   expect(after.getResume(REPO, "40")).toBeNull();
   expect(after.getWorker("40", REPO)?.status).toBe("parked");
  } finally { after.close(); }
 }, 120_000);

 test("a queued resume whose start is refused every tick is dropped (#168)", async () => {
  const h = host({ RANGER_WRITE_TEST: "ghp_principal" });
  h.node("40");
  const journal = h.journal();
  journal.upsertWorker({ repo: REPO, root: 1, nodeId: "40", status: "parked", lane: "implement", phase: "review", pid: null, finishedAt: "2026-10-06T00:00:00Z" });
  journal.enqueueResume({ nodeId: "40", repo: REPO, root: 1, lane: "headless" });
  journal.close();

  const snapshots = await soak(h);

  expect(stillWaking(snapshots)).toEqual({});
  expect(said(snapshots[SETTLED_BY - 1], "40", "resume-dropped")).toBe(true);
 }, 120_000);

 test("a queued resume whose identity read never comes back is escalated once and keeps its place", async () => {
  const h = host({ FAKE_GH_USER_FAIL: "1" });
  h.node("40");
  const journal = h.journal();
  journal.upsertWorker({ repo: REPO, root: 1, nodeId: "40", status: "parked", lane: "implement", phase: "review", pid: null, finishedAt: "2026-10-06T00:00:00Z" });
  journal.enqueueResume({ nodeId: "40", repo: REPO, root: 1, lane: "headless" });
  journal.close();

  const snapshots = await soak(h);

  expect(stillWaking(snapshots)).toEqual({});
  expect(said(snapshots[SETTLED_BY - 1], "40", "queued resume #40 escalated: 3 transient deferrals in a row")).toBe(true);
  expect(discord.posts.filter((p) => p.content.includes("queued resume stuck"))).toHaveLength(1);
  const after = h.journal();
  expect(after.getResume(REPO, "40")).not.toBeNull();
  after.close();
 }, 120_000);
});

test.each(["released", "held"])("probe lock contention defers verification until the lock is %s", async state => {
 const r = await rig({ probe: 'echo "NOT RUN: the probe lock is held by pid 123 (sweep); waited 3601s" >&2; exit 75' });
 const scope = nodeRecoveryScope(REPO, "20");
 let now = new Date();
 r.ctx.now = () => now;
 try {
  const outcome = await runNode("20", r.ctx);
  expect(outcome.detail).toContain("infrastructure recovery");
  expect(outcome.detail).toContain("probe lock is held");
  expect(r.journal.listNodeEvents(REPO, "20").some(event => event.detail?.includes("retrying the full suite"))).toBe(false);
  expect((r.github.comments.get(1) ?? []).some(c => c.body.includes("ranger:probes"))).toBe(false);
  if (state === "released") r.ctx.map.commands.probe = "fake-probe ok {node}";
  let starts = 0;
  for (let tick = 0; tick < TICKS; tick++) {
   now = new Date(now.getTime() + 3_600_000);
   let reserved: number | undefined;
   await sweepMap({ config: r.ctx.config, journal: r.journal, map: r.ctx.map, token: "fixture", botIdentity: "ivy-bot",
    phase: "recovery", now: () => now, respawn: async (_id, _repo, _root, generation) => {
     reserved = generation;
     return process.pid;
    } });
   if (reserved !== undefined) {
    starts++;
    await runNode("20", { ...r.ctx, generation: reserved });
   }
  }
  expect(starts).toBe(state === "released" ? 1 : 2);
  expect(activeRecovery(r.journal, scope)?.status).toBe(state === "released" ? "complete" : "exhausted");
  expect(r.journal.getWorker("20", REPO)?.status).toBe(state === "released" ? "awaiting-merge" : "parked");
  expect(r.journal.deadmanCount()).toBe(0);
 } finally {
  r.journal.close();
  rmSync(r.dir, { recursive: true, force: true });
  restoreEnv();
 }
}, 60_000);

test("a mixed-actor push to a gate-parked PR produces one decision across repeated desk passes", async () => {
 const r = await rig({ test: "false" });
 try {
  await runNode("20", r.ctx);
  const worktree = r.journal.getWorker("20", REPO)!.worktree!;
  const git = gitIn(worktree);
  const branch = await git(["branch", "--show-current"]);
  const saved = await git(["rev-parse", "HEAD"]);
  writeFileSync(join(worktree, "extra.txt"), "new work");
  await git(["add", "extra.txt"]);
  await git(["commit", "-m", "additional work"]);
  await git(["push", "origin", branch]);
  const head = await git(["rev-parse", "HEAD"]);
  await git(["reset", "--hard", saved]);
  const pr = await r.github.createDraftPr(REPO, { head: branch, base: "main", title: "fixture", body: "" });
  r.journal.updateWorker("20", REPO, { status: "parked", phase: "review", prNumber: pr.iid,
   outcome: `browser probes failed twice at ${saved.slice(0, 8)} on PR #1 (exit 1)` });
  r.ctx.config.principal.login = "alice";
  process.env.RANGER_WRITE_TEST = "ghp_write";
  let reads = 0;
  const forge = Object.assign(r.github, { operatorPushRefusal: async () => { reads++; return "push attributed to Bob"; } });
  let starts = 0;
  for (let tick = 0; tick < TICKS; tick++) {
   const desk = await runMergeDesk({ ...r.ctx, github: forge, spawn: async () => process.pid });
   expect(desk.errors).toEqual([]);
   let generation: number | undefined;
   await processResumeQueue({ ...r.ctx, github: forge, configPath: join(r.dir, "ranger.yaml"),
    spawnRunNode: async args => { generation = args.generation; return process.pid; } },
    [{ map: r.ctx.map, token: "ghp_write", botIdentity: r.ctx.botIdentity, errors: [] }], new Set(), () => {});
   if (generation !== undefined) {
    starts++;
    const result = await runNode("20", { ...r.ctx, generation, github: forge });
    expect(result.detail).toContain("Bob");
   }
  }
  expect(reads).toBe(1);
  expect(starts).toBe(1);
  expect(await git(["rev-parse", "HEAD"])).toBe(saved);
  expect(await r.github.sha(branch)).toBe(head);
 } finally {
  r.journal.close();
  rmSync(r.dir, { recursive: true, force: true });
  restoreEnv();
 }
}, 60_000);

function plannedHost(expired: boolean) {
 const plan = fixture();
 const at = expired ? 1 : Date.now();
 plan.handoff.observedAt = plan.handoff.entries[0].startAt = at;
 plan.handoff.expiresAt = plan.handoff.entries[0].endAt = at + 60_000;
 const file = join(dir, "private.json");
 const raw = JSON.stringify(plan);
 writeFileSync(file, raw, { mode: 0o600 });
 const h = host({}, { file, sha256: digest(raw) });
 const frontier = ["10", "11", "12"].map(id => ({
  ref: { id }, node: { id, title: "Survey", kind: "research", autonomy: "auto",
   probes: [{ type: "git-ref-exists", ref: "research/survey" }] },
  status: "open", assignees: [], blockedBy: [], author: "alice", typed: true, parent: { id: "1" },
  url: `https://github.com/${REPO}/issues/${id}`,
 }));
 writeFileSync(join(dir, "soma", "acme__widgets-frontier.json"), JSON.stringify({ repo: REPO, root: "1", frontier }));
 return h;
}

test("an expired planning observation leaves one hold per node and no work", async () => {
 const h = plannedHost(true);
 const snapshots = await soak(h);
 expect(stillWaking(snapshots)).toEqual({});
 for (const id of ["10", "11", "12"]) {
  expect(snapshots.at(-1)?.get(id)?.filter(e => e.includes("outside-window"))).toHaveLength(1);
 }
 expect(discord.posts).toHaveLength(0);
}, 60_000);

test("walk ranks approved research, holds the hard cap and reserves the observation once", async () => {
 const h = plannedHost(false);
 const run = await runCli(["walk", "-c", h.config], h.env);
 const events = eventsByNode(h);
 expect(said(events, "11", '"phase":"reserved"'), run.stdout + run.stderr + JSON.stringify([...events])).toBe(true);
 expect(said(events, "10", '"before":0,"after":1')).toBe(true);
 expect(said(events, "10", '"phase":"reserved"')).toBe(false);
 expect(said(events, "11", '"before":1,"after":0')).toBe(true);
 expect(said(events, "12", "costMinor:hard")).toBe(true);
 expect(discord.posts).toHaveLength(1);
}, 30_000);

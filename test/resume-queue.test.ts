import { modelEndpoint } from "../src/endpoint.ts";
import { pinnedNodeSubstrate } from "../src/node-dependency.ts";
import { describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { loadConfig } from "../src/config.ts";
import { Journal, openJournal, type WorkerStatus, type ImplementPhase } from "../src/journal.ts";
import { LAST_IMPLEMENT_MAP } from "../src/maps.ts";
import type { ChangeRequest, ForgePort } from "../src/forge.ts";
import { walk } from "../src/walk.ts";
import type { SpawnRunNodeArgs } from "../src/spawn.ts";
import { activeRecovery, recordRecovery, nodeRecoveryScope } from "../src/recovery.ts";
import { resumeNode } from "../src/resume.ts";
import { recordThrottle, reviewCooldownScope } from "../src/budget.ts";
import { assembleState, servedMaps, ServeReader, stateFromJournal } from "../src/serve.ts";
import { classifyFrontier } from "../src/route.ts";
import { fakeDiscord, fixturesBin, runCli } from "./support.ts";

const REPO = "acme/widgets";
const NOW = new Date("2026-10-07T10:00:00Z");

function rig() {
 const dir = mkdtempSync(join(tmpdir(), "ranger-resume-queue-"));
 const discord = fakeDiscord();
 const configPath = join(dir, "ranger.yaml");
 const raw = { version: 1,
  maps: [1, 460].map(root => ({ repo: REPO, root, walk: "full", commands: { test: "bun test" },
   discord: { tokenEnv: "RANGER_DISCORD_TOKEN", channelId: String(root) } })),
  auth: { defaultWriteTokenEnv: "RANGER_WRITE_TEST" }, bot: { identity: "ivy-bot" },
  state: { journalPath: join(dir, "journal.sqlite") }, workers: { spawnCapPerDay: 10 },
 };
 writeFileSync(configPath, stringify(raw));
 const config = loadConfig(configPath).config;
 const journal = openJournal(config);
 const data = join(dir, "data"); mkdirSync(data);
 const frontier = (root: number, ids: string[]) => writeFileSync(join(data, `acme__widgets-frontier-${root}.json`), JSON.stringify({
  repo: REPO, root: String(root), frontier: ids.map(id => ({ ref: { id }, node: { id, title: `Build ${id}`, kind: "task", autonomy: "auto", probes: [] },
   status: "open", assignees: [], blockedBy: [], author: "alice", typed: true, url: `https://github.com/${REPO}/issues/${id}` })) }));
 for (const root of [1, 460]) frontier(root, []);
 const state = join(dir, "graph.json"); writeFileSync(state, JSON.stringify({ nodes: {}, decisions: [] }));
 const env = { ...process.env, PATH: `${fixturesBin}:${process.env.PATH ?? ""}`, FAKE_SOMA_DIR: data,
  FAKE_SOMA_STATE: state, RANGER_WRITE_TEST: "ghp_write", RANGER_NO_SPAWN: "1", RANGER_DISCORD_TOKEN: "test",
  RANGER_DISCORD_API_BASE: `http://127.0.0.1:${discord.port}`, RANGER_DISCORD_ALLOW_TEST_OVERRIDE: "1", RANGER_DISCORD_MIN_INTERVAL_MS: "5" };
 const node = (id: string, status = "open") => writeFileSync(join(data, `acme__widgets-node-${id}.json`), JSON.stringify({
  repo: REPO, ref: { id }, node: { id, title: `Build ${id}`, kind: "task", autonomy: "auto" },
  status, assignees: ["ivy-bot"], blockedBy: [], author: "alice", typed: true, url: "" }));
 const worker = (id: string, root = 1, status: WorkerStatus = "parked", lane = "implement", phase: ImplementPhase | null = "review") => {
  journal.upsertWorker({ nodeId: id, repo: REPO, root, status, lane, phase, pid: status === "running" ? process.pid : null, startedAt: status === "claimed" ? new Date().toISOString() : null, finishedAt: "2026-10-06T00:00:00Z", workerPgid: 1234 });
  node(id);
 };
 const queue = (id: string, root = 1) => {
  worker(id, root);
  return journal.enqueueResume({ nodeId: id, repo: REPO, root, lane: "headless" }, NOW);
 };
 return { dir, raw, configPath, config, journal, env, node, worker, queue, frontier,
  cli: (id: string, flags: string[] = [], over: NodeJS.ProcessEnv = {}) => runCli(["resume-node", id, "-c", configPath, ...flags], { ...env, ...over }),
  close() { journal.close(); discord.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

async function withRig(fn: (r: ReturnType<typeof rig>) => Promise<void>) {
 const r = rig();
 const saved = { ...process.env };
 try { Object.assign(process.env, r.env); await fn(r); }
 finally {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved); r.close();
 }
}

function pr(iid = 7): ChangeRequest {
 return { iid, state: "open", draft: false, title: "Build", body: "", headRef: "node/40-x", headSha: "b".repeat(40),
  baseRef: "main", mergeState: "mergeable", mergeCommitSha: null, mergedBy: null, webUrl: "", author: "ivy-bot" };
}

describe("queued resume holds its lane (node #538)", () => {
 test.each([
  ["throttled", false], ["recovery", false], ["throttled", true], ["recovery", true],
  ["throttled with eligible recovery", false], ["throttled with eligible recovery", true],
 ] as const)("%s holds visual work while headless claims, then resumes first (conflict=%s)", async (hold, conflict) => {
  await withRig(async r => {
   r.config.maps[0].lane = "visual";
   for (const id of ["40", "41"]) {
    r.worker(id);
    r.journal.enqueueResume({ nodeId: id, repo: REPO, root: 1, lane: "visual" }, NOW);
   }
   if (conflict) r.journal.setResumeReason(r.journal.getResume(REPO, "40")!, "merge-conflict-resume");
   r.frontier(1, ["50"]);
   r.frontier(460, ["60"]);
   let until: Date;
   if (hold !== "recovery") {
    until = recordThrottle(r.journal, reviewCooldownScope(r.config, REPO), { cooldownMs: 60_000 }, NOW,
     { reason: () => "GitHub rate limit" }).until;
    if (hold === "throttled with eligible recovery") recordRecovery(r.journal, nodeRecoveryScope(REPO, "40"), {
     kind: "infrastructure", operation: "review", evidence: "review unavailable", action: "retry review",
    }, { now: new Date(NOW.getTime() - 60_000) });
   } else {
    const recovery = recordRecovery(r.journal, nodeRecoveryScope(REPO, "40"), {
     kind: "infrastructure", operation: "review", evidence: "review unavailable", action: "retry review",
    }, { now: NOW });
    until = new Date(recovery.nextEligibleAt!);
   }
   const spawned: string[] = [];
   const spawnRunNode = async ({ nodeId }: SpawnRunNodeArgs) => {
    spawned.push(nodeId);
    r.journal.updateWorker(nodeId, REPO, { status: "success" });
    return process.pid;
   };
   const result = await walk({ ...r, now: () => NOW, spawnRunNode });
   expect(result.maps.flatMap(m => m.claimed)).toEqual(["60"]);
   expect(spawned).toEqual(["60"]);
   expect(r.journal.getWorker("50", REPO)).toBeNull();
   expect(r.journal.listResumeQueue().map(q => q.nodeId)).toEqual(["40", "41"]);
   const event = r.journal.listNodeEvents(REPO, "40").find(e => e.detail?.includes("holds the visual implement lane"));
   expect(event?.detail).toContain(hold === "recovery" ? "retry review" : "GitHub rate limit");
   const maps = servedMaps(r.config);
   const reader = new ServeReader(r.config, maps, r.config.state.journalPath);
   const state = stateFromJournal(r.config, maps, reader, NOW);
   expect(state.resumeQueue.visual.head).toMatchObject({ nodeId: "40", starts: false, holdsLane: true });
   expect(event?.detail).toContain(state.resumeQueue.visual.head!.reason);
   expect(state.maps.find(m => m.root === 1)?.next).toMatchObject({ nodeId: "50", waiting: true,
    reason: expect.stringContaining("held by queued resume #40") });
   r.frontier(460, []);
   spawned.length = 0;
   const beforeExpiry = new Date(until.getTime() - 1);
   expect(stateFromJournal(r.config, maps, reader, beforeExpiry).resumeQueue.visual.head).toMatchObject({ nodeId: "40", starts: false, holdsLane: true });
   const held = await walk({ ...r, now: () => beforeExpiry, spawnRunNode });
   expect(spawned).toEqual([]);
   expect(held.maps.flatMap(m => m.claimed)).toEqual([]);
   expect(r.journal.listNodeEvents(REPO, "40").filter(e => e.detail?.includes("holds the visual implement lane"))).toHaveLength(1);
   expect(stateFromJournal(r.config, maps, reader, until).resumeQueue.visual.head).toMatchObject({ nodeId: "40", starts: true });
   const expired = await walk({ ...r, now: () => until, spawnRunNode });
   expect(spawned).toEqual(["40"]);
   expect(expired.maps.flatMap(m => m.claimed)).toEqual([]);
   expect(r.journal.listResumeQueue().map(q => q.nodeId)).toEqual(["41"]);
   expect(r.journal.getHealth(`resume-hold:${REPO}#40`)).toBeNull();
  });
 });

 test.each(["unknown", "human"] as const)("a %s hold that needs a reset frees the lane for later resumes and fresh claims", async kind => {
  await withRig(async r => {
   r.config.maps[0].lane = "visual";
   for (const id of ["40", "41"]) {
    r.worker(id);
    r.journal.enqueueResume({ nodeId: id, repo: REPO, root: 1, lane: "visual" }, NOW);
   }
   recordRecovery(r.journal, nodeRecoveryScope(REPO, "40"), {
    kind, operation: "supervisor", evidence: "database is locked", action: "inspect the unknown result before resuming",
   }, { now: NOW });
   const maps = servedMaps(r.config);
   const { visual } = stateFromJournal(r.config, maps, new ServeReader(r.config, maps, r.config.state.journalPath), NOW).resumeQueue;
   expect(visual.head).toMatchObject({ nodeId: "41", starts: true });
   expect(visual.waits).toEqual([{ repo: REPO, nodeId: "40", reason: expect.stringContaining("database is locked") }]);
   const spawned: string[] = [];
   const tick = () => walk({ ...r, now: () => NOW, spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => {
    spawned.push(nodeId);
    r.journal.updateWorker(nodeId, REPO, { status: "success" });
    return process.pid;
   } });
   await tick();
   expect(spawned).toEqual(["41"]);
   r.frontier(1, ["50"]);
   await tick();
   expect(spawned).toEqual(["41", "50"]);
   expect(r.journal.listResumeQueue().map(q => q.nodeId)).toEqual(["40"]);
   const notes = r.journal.listNodeEvents(REPO, "40").filter(e => e.detail?.includes("database is locked"));
   expect(notes.map(e => e.detail)).toEqual([expect.stringMatching(/^queued resume #40 waits: /)]);
  });
 });

 test.each(["cancel", "drop"] as const)("%s removes a waiting resume's hold bookkeeping", async removal => {
  await withRig(async r => {
   r.queue("40");
   recordThrottle(r.journal, reviewCooldownScope(r.config, REPO), { cooldownMs: 60_000 }, NOW,
    { reason: () => "GitHub rate limit" });
   await walk({ ...r, now: () => NOW });
   expect(r.journal.getHealth(`resume-hold:${REPO}#40`)).not.toBeNull();
   if (removal === "cancel") await resumeNode("40", `${REPO}#1`, r, { cancel: true });
   else {
    r.config.maps[0].walk = "none";
    await walk({ ...r, now: () => NOW });
   }
   expect(r.journal.getResume(REPO, "40")).toBeNull();
   expect(r.journal.getHealth(`resume-hold:${REPO}#40`)).toBeNull();
  });
 });
});

describe("held frontier eligibility (node #336)", () => {
 test("held frontier resumes keep FIFO and phase/PR continuation ahead of fresh claims", async () => {
  await withRig(async r => {
   for (const [id, status] of [["500", "failed"], ["640", "parked"]] as const) {
    r.worker(id, 1, status);
    r.journal.updateWorker(id, REPO, { prNumber: 7, reviewRound: 2, verdictSha: "a".repeat(40) });
    r.journal.enqueueResume({ nodeId: id, repo: REPO, root: 1, lane: "headless" }, NOW);
   }
   r.frontier(1, ["500", "640", "641"]);
   const github = { getPr: async () => pr() } as unknown as ForgePort;
   const spawned: string[] = [];
   const ctx = { ...r, github, now: () => NOW,
    announce: async () => { throw new Error("no fresh claim expected"); },
    claim: async () => { throw new Error("no fresh claim expected"); },
    spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => { spawned.push(nodeId); return process.pid; } };
   await walk(ctx);
   expect(spawned).toEqual(["500"]);
   expect(r.journal.listResumeQueue().map(q => q.nodeId)).toEqual(["640"]);
   expect(r.journal.getWorker("500", REPO)).toMatchObject({ phase: "review", prNumber: 7, reviewRound: 2, verdictSha: "a".repeat(40) });
   r.journal.updateWorker("500", REPO, { status: "success" });
   r.frontier(1, ["640", "641"]);
   await walk(ctx);
   expect(spawned).toEqual(["500", "640"]);
   expect(r.journal.listResumeQueue()).toEqual([]);
   expect(r.journal.getWorker("640", REPO)).toMatchObject({ phase: "review", prNumber: 7, reviewRound: 2, verdictSha: "a".repeat(40) });
   expect(r.journal.getWorker("641", REPO)).toBeNull();
  });
 });

 test("tick agrees with the dashboard past failed #500 and human-blocked #640 without clearing their metadata", async () => {
  await withRig(async r => {
   r.worker("500", 1, "failed", "implement", "implement");
   r.worker("640", 1, "parked", "implement", "implement");
   r.journal.updateWorker("500", REPO, { prNumber: 7, outcome: "worker exited 1", reviewRound: 2, verdictSha: "a".repeat(40), verdictBlockers: 1 });
   r.journal.updateWorker("640", REPO, { prNumber: 8, outcome: "blocked: principal must choose the mouse-sensitivity range", reviewRound: 1, verdictSha: "b".repeat(40) });
   r.frontier(1, ["500", "640", "641", "642"]);
   const before = ["500", "640"].map(id => r.journal.getWorker(id, REPO));
   const maps = servedMaps(r.config);
   const entries = JSON.parse(readFileSync(join(r.env.FAKE_SOMA_DIR, "acme__widgets-frontier-1.json"), "utf8")).frontier;
   const dashboard = assembleState({ maps, workers: r.journal.listWorkers(), titles: new Map(),
    reports: new Map([[maps[0].key, { ok: true, readAt: NOW.toISOString(), source: "ranger",
     frontier: classifyFrontier(entries, r.config.maps[0], {}, "ivy-bot") }]]),
    laneHolders: { visual: null, headless: null }, paused: false, spawnsToday: 0, spawnCap: 10,
    vetoed: () => false, pidAlive: () => false, refreshing: false, refreshError: null, now: NOW });
   expect(dashboard.maps[0].next.nodeId).toBe("641");
   expect(dashboard.maps[0].queued.map(n => n.id)).toEqual(["642"]);
   const claims: string[] = [];
   const announces: string[] = [];
   const spawned: string[] = [];
   const result = await walk({ ...r, now: () => NOW,
    announce: async (_map, node) => { announces.push(node.nodeId); return { messageId: "fixture" }; },
    claim: async (repo, id, identity) => { claims.push(id); return { repo, node: id, held: true, assignees: [identity] }; },
    spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return 999999; } });
   expect(result.maps.flatMap(m => m.claimed)).toEqual([dashboard.maps[0].next.nodeId!]);
   expect(claims).toEqual(["641"]);
   expect(announces).toEqual(claims);
   expect(spawned).toEqual(claims);
   expect(["500", "640"].map(id => r.journal.getWorker(id, REPO))).toEqual(before);
   expect(r.journal.listResumeQueue()).toEqual([]);
  });
 });

 for (const status of ["failed", "parked"] as const) {
  test(`the Build now CLI refuses a ${status} frontier worker with Resume guidance`, async () => {
   await withRig(async r => {
    r.worker("500", 1, status);
    r.journal.updateWorker("500", REPO, { prNumber: 7, outcome: "blocked: principal must choose the mouse-sensitivity range" });
    r.frontier(1, ["500"]);
    const before = r.journal.getWorker("500", REPO);
    const result = await runCli(["build-now", "500", "--map", REPO + "#1", "--force", "-c", r.configPath], r.env);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/resume-node.*Resume/i);
    expect(r.journal.getWorker("500", REPO)).toEqual(before);
    expect(r.journal.spawnsToday()).toBe(0);
    expect(r.journal.listEvents(REPO)).toEqual([]);
   });
  });

  test(`explicit resume preserves a ${status} frontier worker's phase and PR`, async () => {
   await withRig(async r => {
    r.worker("500", 1, status);
    r.journal.updateWorker("500", REPO, { prNumber: 7, reviewRound: 2, verdictSha: "a".repeat(40) });
    r.frontier(1, ["500"]);
    const spawned: string[] = [];
    const result = await resumeNode("500", REPO + "#1", { ...r,
     spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return 999999; } });
    expect(result).toMatchObject({ kind: "started" });
    expect(spawned).toEqual(["500"]);
    expect(r.journal.getWorker("500", REPO)).toMatchObject({ phase: "review", prNumber: 7, reviewRound: 2, verdictSha: "a".repeat(40) });
   });
  });
 }
});

describe("resume-node CLI", () => {
 test("explicit map without a row refuses clearly, including a row disappearing after map selection", async () => {
  await withRig(async r => {
   const result = await r.cli("40", ["--map", REPO + "#1", "--when-free"]);
   expect(result.code).not.toBe(0);
   expect(result.stderr).toContain("no unique journal row for node 40");
   r.worker("40");
   const getWorker = spyOn(r.journal, "getWorker").mockReturnValue(null);
   try {
    await expect(resumeNode("40", REPO + "#1", r, { whenFree: true }))
     .rejects.toThrow(`no journal row for node 40 on ${REPO} — nothing to resume`);
   } finally { getWorker.mockRestore(); }
  });
 });

 test("held lane queues durably, records queued, and repeated requests keep FIFO position", async () => {
  await withRig(async r => {
   r.worker("40"); r.worker("41", 460, "running");
   const result = await r.cli("40", ["--when-free"]);
   expect(result.code).toBe(0);
   expect(JSON.parse(result.stdout)).toMatchObject({ nodeId: "40", root: 1, queued: true, lane: "headless" });
   const entry = r.journal.listResumeQueue()[0];
   expect(r.journal.getWorker("40", REPO)).toMatchObject({ status: "parked", pid: null });
   expect(r.journal.spawnsToday()).toBe(0);
   expect((await r.cli("40", ["--when-free"])).code).toBe(0);
   expect(r.journal.listResumeQueue()).toEqual([entry]);
   expect(r.journal.listEvents(REPO).filter(e => e.kind === "resume-queued")).toHaveLength(1);
   expect(r.journal.listEvents(REPO).some(e => e.kind === "sweep")).toBe(false);
   const reader = Journal.openReadOnly(r.config.state.journalPath)!;
   expect(reader.listResumeQueue()).toEqual([entry]); reader.close();
  });
 });

 for (const gate of ["pause", "cap"] as const) {
  test(`${gate} retains a held-lane request, and later requests remain FIFO after the hold clears`, async () => {
   await withRig(async r => {
    r.worker("40"); r.worker("41", 460, "running");
    if (gate === "pause") r.journal.setPaused(true);
    else for (let i = 0; i < r.config.workers.spawnCapPerDay; i++) r.journal.recordSpawn(NOW);
    expect((await r.cli("40", ["--when-free"])).code).toBe(0);
    const first = r.journal.listResumeQueue()[0];
    r.journal.updateWorker("41", REPO, { status: "parked" });
    const spawned: string[] = [];
    const ctx = { ...r, now: () => NOW, spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => {
     spawned.push(nodeId); return process.pid;
    } };
    const held = await resumeNode("41", undefined, ctx, { whenFree: true });
    expect(held).toMatchObject({ nodeId: "41", queued: true });
    const second = r.journal.listResumeQueue()[1];
    expect(r.journal.listResumeQueue()).toEqual([first, second]);
    if (gate === "pause") r.journal.setPaused(false);
    else r.config.workers.spawnCapPerDay++;
    expect(await resumeNode("41", undefined, ctx, { whenFree: true })).toMatchObject({ queued: true });
    expect(await resumeNode("40", undefined, ctx, { whenFree: true })).toMatchObject({ queued: true });
    expect(spawned).toEqual([]);
    expect(r.journal.listResumeQueue()).toEqual([first, second]);
    expect(r.journal.listEvents(REPO).filter(e => e.kind === "resume-queued")).toHaveLength(2);
    expect(r.journal.getWorker("40", REPO)?.status).toBe("parked");
    expect(r.journal.getWorker("41", REPO)?.status).toBe("parked");
    await walk(ctx);
    expect(spawned).toEqual(["40"]);
    expect(r.journal.listResumeQueue()).toEqual([second]);
   });
  });

  test(`${gate} does not hold an immediate operator resume on a free lane`, async () => {
   await withRig(async r => {
    r.worker("40");
    if (gate === "pause") r.journal.setPaused(true);
    else for (let i = 0; i < r.config.workers.spawnCapPerDay; i++) r.journal.recordSpawn(new Date());
    const before = r.journal.spawnsToday();
    const result = await resumeNode("40", undefined, { ...r, spawnRunNode: async () => process.pid }, { whenFree: true });
    expect(result).toMatchObject({ nodeId: "40", kind: "started" });
    expect(r.journal.listResumeQueue()).toEqual([]);
    expect(r.journal.getWorker("40", REPO)?.status).toBe("claimed");
    expect(r.journal.spawnsToday()).toBe(before);
   });
  });
 }

 test("a backlog in another implement lane leaves a free-lane resume immediate", async () => {
  await withRig(async r => {
   r.queue("40");
   r.config.maps[1].lane = "visual";
   r.worker("41", 460);
   const spawned: string[] = [];
   const result = await resumeNode("41", undefined, { ...r, spawnRunNode: async ({ nodeId }) => {
    spawned.push(nodeId); return process.pid;
   } }, { whenFree: true });
   expect(result).toMatchObject({ pid: process.pid });
   expect(spawned).toEqual(["41"]);
   expect(r.journal.listResumeQueue().map(e => e.nodeId)).toEqual(["40"]);
  });
 });

 test("requeue reports the stored lane after the map's lane changes", async () => {
  await withRig(async r => {
   const entry = r.queue("40");
   r.config.maps[0].lane = "visual";
   r.journal.setPaused(true);
   const result = await resumeNode("40", undefined, r, { whenFree: true });
   expect(result).toMatchObject({ queued: true, lane: entry.lane, queuedAt: entry.queuedAt });
   expect(r.journal.listResumeQueue()).toEqual([entry]);
  });
 });

 for (const [lane, phase] of [["research", null], ["implement", "close"]] as const) {
  test(`${lane}/${phase} resumes immediately despite backlog, pause and cap`, async () => {
   await withRig(async r => {
    r.queue("40"); r.worker("41", 460, "parked", lane, phase);
    r.journal.setPaused(true);
    for (let i = 0; i < r.config.workers.spawnCapPerDay; i++) r.journal.recordSpawn(new Date());
    const result = await resumeNode("41", undefined, { ...r, spawnRunNode: async () => process.pid }, { whenFree: true });
    expect(result).toMatchObject({ nodeId: "41", was: "parked", pid: process.pid });
    expect(r.journal.getWorker("41", REPO)?.status).toBe("claimed");
    expect(r.journal.listResumeQueue().map(e => e.nodeId)).toEqual(["40"]);
   });
  });
 }

 for (const [name, lane, phase, held] of [
  ["free implement lane", "implement", "review", false],
  ["research resume", "research", null, true],
  ["close-only resume", "implement", "close", true],
 ] as const) {
  test(`${name} resumes immediately through the ordinary resume path`, async () => {
   await withRig(async r => {
    r.worker("40", 460, "failed", lane, phase);
    if (held) r.worker("41", 1, "running");
    const result = await resumeNode("40", undefined, { ...r, spawnRunNode: async () => process.pid }, { whenFree: true });
    expect(result).toMatchObject({ nodeId: "40", root: 460, was: "failed", pid: process.pid });
    expect(r.journal.listResumeQueue()).toEqual([]);
    expect(r.journal.getWorker("40", REPO)).toMatchObject({ status: "claimed", workerPgid: null, finishedAt: null, phase });
    expect(r.journal.getHealth(LAST_IMPLEMENT_MAP)).toBe(held ? null : REPO + "#460");
    expect(r.journal.spawnsToday()).toBe(0);
   });
  });
 }

 test("cancel removes only the selected queued node with an event; absent entry refuses", async () => {
  await withRig(async r => {
   r.queue("40"); r.queue("41", 460);
   expect((await r.cli("40", ["--cancel"])).code).toBe(0);
   expect(r.journal.listResumeQueue().map(e => e.nodeId)).toEqual(["41"]);
   expect(r.journal.listEvents(REPO).find(e => e.kind === "resume-cancelled")?.nodeId).toBe("40");
   expect((await r.cli("40", ["--cancel"])).code).not.toBe(0);
   expect(r.journal.getWorker("40", REPO)?.status).toBe("parked");
  });
 });

 for (const removed of ["map", "repo"] as const) {
  test(`cancel works after the queued ${removed} is deregistered, retaining the identity gate`, async () => {
   await withRig(async r => {
    r.queue("40"); r.queue("41", 460);
    if (removed === "map") r.raw.maps.shift();
    else for (const map of r.raw.maps) map.repo = "acme/other";
    writeFileSync(r.configPath, stringify(r.raw));
    const entries = r.journal.listResumeQueue();
    for (const token of ["ghp_principal", ""]) {
     expect((await r.cli("40", ["--cancel", "--map", REPO + "#1"], { RANGER_WRITE_TEST: token })).code).not.toBe(0);
     expect(r.journal.listResumeQueue()).toEqual(entries);
    }
    expect((await r.cli("40", ["--cancel", "--map", REPO + "#1"])).code).toBe(0);
    expect(r.journal.listResumeQueue()).toEqual([entries[1]]);
    expect(r.journal.listEvents(REPO).find(e => e.kind === "resume-cancelled")?.nodeId).toBe("40");
    expect(r.journal.getWorker("40", REPO)?.status).toBe("parked");
    expect((await r.cli("40", ["--cancel"])).code).not.toBe(0);
   });
  });
 }

 test("plain resume still refuses a held lane; force starts; conflicting flags refuse", async () => {
  await withRig(async r => {
   r.worker("40"); r.worker("41", 460, "running");
   expect((await r.cli("40")).code).not.toBe(0);
   for (const flags of [["--cancel", "--when-free"], ["--when-free", "--force"], ["--cancel", "--force"]]) {
    expect((await r.cli("40", flags)).code).not.toBe(0);
   }
   expect(r.journal.listResumeQueue()).toEqual([]);
   expect(await resumeNode("40", undefined, { ...r, spawnRunNode: async () => process.pid }, { force: true })).toMatchObject({ kind: "started" });
   expect(r.journal.getWorker("40", REPO)?.status).toBe("claimed");
  });
 });

 test("queueing and immediate startup retain the identity gate", async () => {
  await withRig(async r => {
   r.worker("40"); r.worker("41", 460, "running");
   const result = await r.cli("40", ["--when-free"], { RANGER_WRITE_TEST: "ghp_principal" });
   expect(result.code).not.toBe(0);
   expect(r.journal.listResumeQueue()).toEqual([]);
   r.journal.updateWorker("41", REPO, { status: "success" });
   expect((await r.cli("40", ["--when-free"], { RANGER_WRITE_TEST: "ghp_principal" })).code).not.toBe(0);
   expect(r.journal.getWorker("40", REPO)?.status).toBe("parked");
  });
 });
});

describe("resume-queue-starts-when-lane-frees", () => {
 test("deregistered head retains FIFO until cancellation allows the next entry to start", async () => {
  await withRig(async r => {
   const head = r.queue("40"); const next = r.queue("41", 460);
   r.config.maps.shift();
   r.raw.maps.shift(); writeFileSync(r.configPath, stringify(r.raw));
   const spawned: string[] = [];
   const ctx = { ...r, spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => { spawned.push(nodeId); return process.pid; } };
   for (let i = 0; i < 2; i++) {
    await walk(ctx);
    expect(spawned).toEqual([]);
    expect(r.journal.listResumeQueue()).toEqual([head, next]);
   }
   expect(r.journal.listEvents(REPO).some(e => e.kind === "resume-dropped")).toBe(false);
   expect((await r.cli("40", ["--cancel"])).code).toBe(0);
   await walk(ctx);
   expect(spawned).toEqual(["41"]);
   expect(r.journal.listResumeQueue()).toEqual([]);
  });
 });

 test("infrastructure holds preserve queue entries and spend no failed-start or spawn budget", async () => {
  await withRig(async r => {
   r.queue("40");
   let now = NOW;
   let calls = 0;
   const tick = () => walk({ ...r, now: () => now, spawnRunNode: async () => { calls++; throw new Error("spawn unavailable"); } });
   await tick();
   expect(calls).toBe(1);
   expect(r.journal.getResume(REPO, "40")?.failedStarts).toBe(0);
   for (let i = 0; i < 4; i++) await tick();
   expect(calls).toBe(1);
   const scope = nodeRecoveryScope(REPO, "40");
   expect(activeRecovery(r.journal, scope)?.attempts).toBe(1);
   now = new Date(activeRecovery(r.journal, scope)!.nextEligibleAt!);
   await tick();
   expect(calls).toBe(2);
   expect(activeRecovery(r.journal, scope)?.attempts).toBe(2);
   expect(r.journal.getResume(REPO, "40")?.failedStarts).toBe(0);
   expect(r.journal.spawnsToday(now)).toBe(0);
  });
 });

 test("RANGER_NO_SPAWN defers without charging the daily cap or dropping queued work", async () => {
  await withRig(async r => {
   r.queue("40", 460); r.queue("41"); r.frontier(1, ["20"]);
   const tick = () => walk({ ...r, now: () => NOW });
   const first = await tick();
   expect(first.maps.flatMap(m => m.claimed)).toEqual(["20"]);
   expect(r.journal.getWorker("40", REPO)?.status).toBe("parked");
   expect(r.journal.getResume(REPO, "40")?.failedStarts).toBe(0);
   r.frontier(1, []); r.journal.updateWorker("20", REPO, { status: "success" });
   await tick(); await tick();
   expect(r.journal.getResume(REPO, "40")).not.toBeNull();
   expect(r.journal.getResume(REPO, "41")).not.toBeNull();
   expect(r.journal.listEvents(REPO).some(e => e.kind === "resume-dropped")).toBe(false);
   expect(r.journal.spawnsToday(NOW)).toBe(0);
  });
 });

 test("an immediate when-free start spends no spawn and leaves another lane's queue eligible", async () => {
  await withRig(async r => {
   r.config.maps[1].lane = "visual"; r.config.workers.spawnCapPerDay = 1;
   r.worker("40"); r.worker("41", 460);
   r.journal.enqueueResume({ nodeId: "41", repo: REPO, root: 460, lane: "visual" }, NOW);
   const spawned: string[] = [];
   const ctx = { ...r, now: () => NOW, spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => {
    spawned.push(nodeId); return process.pid;
   } };
   expect(await resumeNode("40", undefined, ctx, { whenFree: true })).toMatchObject({ kind: "started", pid: process.pid });
   expect(r.journal.spawnsToday(NOW)).toBe(0);
   await walk(ctx);
   expect(spawned).toEqual(["40", "41"]);
   expect(r.journal.listResumeQueue()).toEqual([]);
   expect(r.journal.spawnsToday(NOW)).toBe(1);
  });
 });

 test("an immediate when-free spawn error restores the row and spends no budget", async () => {
  await withRig(async r => {
   r.worker("40");
   const before = r.journal.getWorker("40", REPO);
   await expect(resumeNode("40", undefined, { ...r, now: () => NOW,
    spawnRunNode: async () => { throw new Error("spawn failed"); } }, { whenFree: true }))
    .rejects.toThrow("spawn failed");
   expect(r.journal.getWorker("40", REPO)).toMatchObject({ ...before, generation: (before?.generation ?? 0) + 1, workerPgid: null, outcome: expect.stringContaining("spawn failed"), parkReason: expect.stringContaining('"kind":"other"') });
   expect(r.journal.spawnsToday(NOW)).toBe(0);
  });
 });

 test("FIFO across maps: held queue waits, A alone starts, then B after A releases", async () => {
  await withRig(async r => {
   r.queue("40", 460); r.queue("41"); r.worker("42", 1, "running");
   const spawned: string[] = [];
   const launches: SpawnRunNodeArgs[] = [];
   const tick = () => walk({ ...r, spawnRunNode: async (args) => { launches.push(args); spawned.push(args.nodeId); return process.pid; }, now: () => NOW });
   await tick(); expect(spawned).toEqual([]);
   r.journal.updateWorker("42", REPO, { status: "success" });
   await tick(); expect(spawned).toEqual(["40"]);
   expect(launches[0]).toMatchObject({ nodeId: "40", repo: REPO, root: 460, configPath: r.configPath });
   expect(launches[0].cliEntry).toEndWith("/src/cli.ts");
   expect(r.journal.listResumeQueue().map(e => e.nodeId)).toEqual(["41"]);
   expect(r.journal.getWorker("40", REPO)).toMatchObject({ status: "claimed", pid: process.pid, workerPgid: null, finishedAt: null, phase: "review" });
   expect(r.journal.getHealth(LAST_IMPLEMENT_MAP + ".headless")).toBe(REPO + "#460");
   expect(r.journal.spawnsToday(NOW)).toBe(1);
   await tick(); expect(spawned).toEqual(["40"]);
   r.journal.updateWorker("40", REPO, { status: "success" });
   await tick(); expect(spawned).toEqual(["40", "41"]);
   expect(r.journal.listResumeQueue()).toEqual([]);
   expect(r.journal.listEvents(REPO).filter(e => e.kind === "resume-started")).toHaveLength(2);
  });
 });

 test("started resume prevents all same-lane fresh claims even when its worker finishes during the tick", async () => {
  await withRig(async r => {
   r.queue("40", 460); r.frontier(1, ["20"]); r.frontier(460, ["21"]);
   const spawned: string[] = [];
   const result = await walk({ ...r, spawnRunNode: async ({ nodeId }) => {
    spawned.push(nodeId); r.journal.updateWorker(nodeId, REPO, { status: "success" }); return process.pid;
   } });
   expect(spawned).toEqual(["40"]);
   expect(result.maps.flatMap(m => m.claimed)).toEqual([]);
   expect(r.journal.getWorker("20", REPO)).toBeNull(); expect(r.journal.getWorker("21", REPO)).toBeNull();
  });
 });

 test("independent implement lanes each start their first resume", async () => {
  await withRig(async r => {
   r.config.maps[1].lane = "visual";
   r.queue("40"); r.worker("41", 460);
   r.journal.enqueueResume({ nodeId: "41", repo: REPO, root: 460, lane: "visual" });
   const spawned: string[] = [];
   await walk({ ...r, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["40", "41"]);
  });
 });

 test("merge-desk send-back takes the lane before a queued resume", async () => {
  await withRig(async r => {
   r.queue("41"); r.worker("40", 460, "awaiting-merge", "implement", "awaiting-merge");
   r.journal.updateWorker("40", REPO, { prNumber: 7 });
   const github = { getPr: async () => ({ ...pr(), mergeState: "conflict" }),
    listComments: async () => [{ id: 1, author: "ivy-bot", body: `<!-- ranger:review round=5 sha=${pr().headSha} blockers=0 majors=0 nits=1 -->\nclean` }],
    checkRunsFor: async () => [], issueLabels: async () => [] } as unknown as ForgePort;
   const spawned: string[] = [];
   await walk({ ...r, github, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["40"]);
   expect(r.journal.listResumeQueue().map(e => e.nodeId)).toEqual(["41"]);
  });
 });

 for (const gate of ["pause", "cap"] as const) {
  test(`${gate} retains the queue; clearing it permits a start`, async () => {
   await withRig(async r => {
    r.queue("40");
    if (gate === "pause") r.journal.setPaused(true);
    else for (let i = 0; i < r.config.workers.spawnCapPerDay; i++) r.journal.recordSpawn(NOW);
    r.journal.updateWorker("40", REPO, { prNumber: 7 });
    const calls = join(r.dir, "calls"); writeFileSync(calls, ""); process.env.FAKE_SOMA_CALLS = calls;
    let reads = 0;
    const github = { getPr: async () => { reads++; return pr(); } } as unknown as ForgePort;
    const spawned: string[] = [];
    const tick = () => walk({ ...r, github, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; }, now: () => NOW });
    await tick(); expect(spawned).toEqual([]); expect(r.journal.listResumeQueue()).toHaveLength(1);
    // The desk reads parked PRs even while paused/capped, and the sweep's closure
    // pass reads the parked row's node once; the queue adds no read of either.
    expect(reads).toBe(1);
    expect(readFileSync(calls, "utf8").split("\n").filter(line => line.startsWith("node ")).length).toBe(1);
    if (gate === "pause") r.journal.setPaused(false);
    else r.config.workers.spawnCapPerDay++;
    await tick(); expect(spawned).toEqual(["40"]); expect(r.journal.listResumeQueue()).toEqual([]);
   });
  });
 }

 for (const reason of ["node closed", "released", "PR merged", "PR closed", "claimed", "running", "walk none"] as const) {
  test(`drops ${reason} with a reason and considers the next entry`, async () => {
   await withRig(async r => {
    r.queue("40"); r.queue("41", 460);
    if (reason === "node closed") r.node("40", "closed");
    if (["released", "claimed", "running"].includes(reason)) r.journal.updateWorker("40", REPO, { status: reason as WorkerStatus,
     pid: reason === "running" ? process.pid : null, startedAt: reason === "claimed" ? new Date().toISOString() : null });
    if (reason.startsWith("PR")) r.journal.updateWorker("40", REPO, { status: "failed", prNumber: 7 });
    if (reason === "walk none") r.config.maps[0].walk = "none";
    const github = { getPr: async () => ({ ...pr(), state: reason === "PR merged" ? "merged" : "closed" }) } as unknown as ForgePort;
    const spawned: string[] = [];
    await walk({ ...r, github, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
    // An in-flight implement row still holds the lane after its queue entry is dropped.
    // A failed row whose PR merged gets its close from the merge desk (myelin #324).
    expect(spawned).toEqual(["claimed", "running"].includes(reason) ? [] : reason === "PR merged" ? ["40", "41"] : ["41"]);
    expect(r.journal.listResumeQueue().some(e => e.nodeId === "40")).toBe(false);
    const event = r.journal.listEvents(REPO).find(e => e.kind === "resume-dropped" && e.nodeId === "40");
    // The desk runs first, so the merged row's close is already running when the queue reads it.
    expect(event?.detail).toContain(reason === "walk none" ? "walk: none" : reason === "PR merged" ? "running" : reason.split(" ").at(-1)!);
   });
  });
 }

 test("a moved PR head still starts, using one PR read shared with the desk", async () => {
  await withRig(async r => {
   r.queue("40"); r.journal.updateWorker("40", REPO, { prNumber: 7, verdictSha: "a".repeat(40) });
   let reads = 0;
   const github = { getPr: async () => { reads++; return pr(); } } as unknown as ForgePort;
   const spawned: string[] = [];
   await walk({ ...r, github, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(reads).toBe(1); expect(spawned).toEqual(["40"]); expect(r.journal.listResumeQueue()).toEqual([]);
  });
 });

 test("closed node is dropped even while another worker holds its lane", async () => {
  await withRig(async r => {
   r.queue("40"); r.queue("41", 460); r.worker("42", 1, "running"); r.node("40", "closed");
   const spawned: string[] = [];
   await walk({ ...r, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual([]);
   expect(r.journal.listResumeQueue().map(e => e.nodeId)).toEqual(["41"]);
   // The sweep's closure pass (node #171) finishes the closed node's row before
   // the queue runs, so the queue sees a released row rather than the closed node.
   expect(r.journal.getWorker("40", REPO)?.status).toBe("released");
   expect(r.journal.listEvents(REPO).find(e => e.kind === "resume-dropped")?.detail).toBe("worker row is released");
  });
 });

 for (const failure of ["node", "PR"] as const) {
 test(`${failure} validation failure retains FIFO without counting and permits shared-lane claims`, async () => {
  await withRig(async r => {
   r.queue("40"); r.queue("41", 460); r.journal.updateWorker("40", REPO, { status: "failed", prNumber: 7 });
   const entries = r.journal.listResumeQueue();
   if (failure === "node") rmSync(join(r.env.FAKE_SOMA_DIR, "acme__widgets-node-40.json"));
   r.frontier(1, ["20"]);
   r.frontier(460, ["21"]);
   let readFails = failure === "PR";
   let reads = 0;
   const github = { getPr: async () => {
    reads++;
    if (readFails) throw new Error("read failed");
    return pr();
   } } as unknown as ForgePort;
   const spawned: string[] = [];
   const tick = () => walk({ ...r, github, now: () => NOW,
    spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   for (let attempt = 0; attempt < 2; attempt++) {
    const result = await tick();
    expect(spawned).toEqual(["20"]);
    expect(r.journal.listResumeQueue()).toEqual(entries);
    expect(result.maps.flatMap(m => m.claimed)).toEqual(attempt === 0 ? ["20"] : []);
    expect(result.maps.flatMap(m => m.errors)).toEqual([]);
    expect(r.journal.getWorker("40", REPO)?.status).toBe("failed");
    expect(r.journal.getWorker("41", REPO)?.status).toBe("parked");
    expect(r.journal.spawnsToday(NOW)).toBe(1);
    // The desk reads the failed row's PR each tick (it may yet be merged), and
    // the queue's validation shares that read.
    expect(reads).toBe(attempt + 1);
   }
   expect(r.journal.listEvents(REPO).some(e => e.kind === "resume-dropped")).toBe(false);
   const event = r.journal.listEvents(REPO).find(e => e.kind === "sweep" && e.detail?.includes("queued resume #40 deferred"));
   expect(event?.detail).toContain("validation failed");
   expect(event?.detail).toContain(failure === "node" ? "no fixture" : "read failed");
   r.journal.updateWorker("20", REPO, { status: "success" });
   r.frontier(1, []); r.frontier(460, []);
   r.node("40"); readFails = false;
   const recovered = await tick();
   expect(spawned).toEqual(["20", "40"]);
   expect(r.journal.listResumeQueue()).toEqual([entries[1]]);
   expect(recovered.maps.flatMap(m => m.claimed)).toEqual([]);
   expect(r.journal.spawnsToday(NOW)).toBe(2);
   r.journal.updateWorker("40", REPO, { status: "success" });
   const next = await tick();
   expect(spawned).toEqual(["20", "40", "41"]);
   expect(r.journal.listResumeQueue()).toEqual([]);
   expect(next.maps.flatMap(m => m.claimed)).toEqual([]);
  });
 });
 }

 for (const failure of ["validation", "no PID"] as const) {
 test(`${failure} failure retains its entry without blocking an independent lane`, async () => {
  await withRig(async r => {
   r.config.maps[1].lane = "visual";
   const entry = r.queue("40");
   if (failure === "validation") rmSync(join(r.env.FAKE_SOMA_DIR, "acme__widgets-node-40.json"));
   r.frontier(460, ["21"]);
   const spawned: string[] = [];
   const result = await walk({ ...r, spawnRunNode: async ({ nodeId }) => {
    if (nodeId === "40") return null;
    spawned.push(nodeId); return process.pid;
   } });
   expect(spawned).toEqual(["21"]);
   expect(result.maps.flatMap(m => m.claimed)).toEqual(["21"]);
   expect(r.journal.listResumeQueue()).toEqual([{ ...entry, failedStarts: 0 }]);
   if (failure === "validation") expect(result.maps.flatMap(m => m.errors)).toEqual([]);
   else expect(activeRecovery(r.journal, nodeRecoveryScope(REPO, "40"))?.evidence).toContain("no PID");
  });
 });
 }

 for (const independent of [false, true]) {
 test(`credential-gated queue preserves FIFO ${independent ? "without blocking an independent lane" : "and permits shared-lane claims"}`, async () => {
  await withRig(async r => {
   if (independent) r.config.maps[1].lane = "visual";
   const repo = "acme/unavailable";
   r.config.maps.unshift({ ...r.config.maps[0], repo });
   r.config.auth.writeTokens[repo] = "RANGER_QUEUE_UNAVAILABLE_TEST";
   delete process.env.RANGER_QUEUE_UNAVAILABLE_TEST;
   r.journal.setHealth(LAST_IMPLEMENT_MAP, repo + "#1");
   r.journal.upsertWorker({ nodeId: "40", repo, root: 1, status: "parked", lane: "implement", phase: "review" });
   const entry = r.journal.enqueueResume({ nodeId: "40", repo, root: 1, lane: "headless" });
   r.worker("41", 460);
   const second = r.journal.enqueueResume({ nodeId: "41", repo: REPO, root: 460, lane: independent ? "visual" : "headless" });
   r.frontier(1, ["20"]);
   r.frontier(460, ["21"]);
   const spawned: string[] = [];
   const tick = () => walk({ ...r, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   const result = await tick();
   expect(spawned).toEqual(independent ? ["41", "20"] : ["20"]);
   expect(result.maps.flatMap(m => m.claimed)).toEqual(["20"]);
   expect(r.journal.listResumeQueue()).toEqual(independent ? [{ ...entry, failedStarts: 1 }] : [{ ...entry, failedStarts: 1 }, second]);
   expect(result.maps.find(m => m.repo === repo)?.errors.join(" ")).toContain("RANGER_QUEUE_UNAVAILABLE_TEST");
   expect(result.maps.find(m => m.repo === repo)?.gateReason).toContain("RANGER_QUEUE_UNAVAILABLE_TEST");
   expect(result.maps.filter(m => m.repo === REPO).flatMap(m => m.errors).join(" ")).not.toContain("RANGER_QUEUE_UNAVAILABLE_TEST");
   expect(r.journal.listEvents(repo).find(e => e.kind === "sweep")?.detail).toContain("queued resume #40 deferred");
  });
 });
 }

 test("a changed map lane defers the head without a definitive drop or a lane reservation", async () => {
  await withRig(async r => {
   const head = r.queue("40"); const next = r.queue("41", 460);
   r.config.maps[0].lane = "visual";
   r.frontier(460, ["21"]);
   const spawned: string[] = [];
   await walk({ ...r, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["21"]);
   expect(r.journal.listResumeQueue()).toEqual([head, next]);
   expect(r.journal.listEvents(REPO).some(e => e.kind === "resume-dropped")).toBe(false);
  });
 });

 test("a row activated during validation is dropped rather than restarted", async () => {
  await withRig(async r => {
   r.queue("40"); r.queue("41", 460); r.journal.updateWorker("40", REPO, { status: "failed", prNumber: 7 });
   const github = { getPr: async () => {
    r.journal.updateWorker("40", REPO, { status: "running", phase: "close" }); return pr();
   } } as unknown as ForgePort;
   const spawned: string[] = [];
   await walk({ ...r, github, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["41"]);
   expect(r.journal.getWorker("40", REPO)?.status).toBe("running");
   expect(r.journal.listResumeQueue()).toEqual([]);
   expect(r.journal.listEvents(REPO).find(e => e.kind === "resume-dropped")?.detail).toContain("running");
  });
 });

 test("one queued start spends the last spawn, retaining the other lane's entry", async () => {
  await withRig(async r => {
   r.config.maps[1].lane = "visual"; r.config.workers.spawnCapPerDay = 1;
   r.queue("40"); r.worker("41", 460);
   r.journal.enqueueResume({ nodeId: "41", repo: REPO, root: 460, lane: "visual" });
   const spawned: string[] = [];
   await walk({ ...r, now: () => NOW, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["40"]); expect(r.journal.spawnsToday(NOW)).toBe(1);
   expect(r.journal.listResumeQueue().map(e => e.nodeId)).toEqual(["41"]);
  });
 });

 test("a transient identity read defers the head without counting a failed start", async () => {
  await withRig(async r => {
   const entry = r.queue("40");
   process.env.FAKE_GH_USER_FAIL = "1";
   const spawned: string[] = [];
   const result = await walk({ ...r, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual([]);
   expect(result.maps.every(m => m.gated)).toBe(true);
   expect(result.maps[0].gateReason).toContain("cannot resolve the identity behind the write token");
   expect(r.journal.listResumeQueue()).toEqual([entry]);
   expect(r.journal.listEvents(REPO).find(e => e.kind === "sweep")?.detail).toContain("queued resume #40 deferred: start failed");
   delete process.env.FAKE_GH_USER_FAIL;
   await walk({ ...r, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["40"]);
   expect(r.journal.listResumeQueue()).toEqual([]);
  });
 });

 test("identity refusal counts failed starts and drops after three without starting", async () => {
  await withRig(async r => {
   r.queue("40");
   process.env.RANGER_WRITE_TEST = "ghp_principal";
   const spawned: string[] = [];
   const result = await walk({ ...r, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual([]); expect(r.journal.listResumeQueue()).toHaveLength(1);
   expect(result.maps.every(m => m.gated)).toBe(true);
   expect(r.journal.getWorker("40", REPO)?.status).toBe("parked");
   expect(r.journal.getResume(REPO, "40")?.failedStarts).toBe(1);
   await walk({ ...r, spawnRunNode: async () => { throw new Error("must not spawn"); } });
   expect(r.journal.getResume(REPO, "40")?.failedStarts).toBe(2);
   await walk({ ...r, spawnRunNode: async () => { throw new Error("must not spawn"); } });
   expect(r.journal.getResume(REPO, "40")).toBeNull();
   expect(r.journal.listEvents(REPO).find(e => e.kind === "resume-dropped")?.detail)
    .toContain("last error: start failed: configured bot.identity");
   expect(r.journal.spawnsToday()).toBe(0);
  });
 });

 for (const [lane, phase] of [["research", null], ["implement", "close"]] as const) {
  test(`a failed queued ${lane}/${phase} resume leaves same-lane implement capacity available`, async () => {
   await withRig(async r => {
    const entry = r.queue("40");
    r.worker("40", 1, "parked", lane, phase);
    const before = r.journal.getWorker("40", REPO);
    r.frontier(460, ["21"]);
    const spawned: string[] = [];
    const result = await walk({ ...r, spawnRunNode: async ({ nodeId }) => {
     spawned.push(nodeId);
     if (nodeId === "40") throw new Error("spawn failed");
     return process.pid;
    } });
    expect(spawned).toEqual(["40", "21"]);
    expect(result.maps.flatMap(m => m.claimed)).toEqual(["21"]);
    expect(activeRecovery(r.journal, nodeRecoveryScope(REPO, "40"))?.evidence).toContain("spawn failed");
    expect(r.journal.listResumeQueue()).toEqual([{ ...entry, failedStarts: 0 }]);
    expect(r.journal.getWorker("40", REPO)).toMatchObject({ ...before, generation: expect.any(Number), workerPgid: null, outcome: expect.stringContaining("worker start failed"), parkReason: expect.stringContaining('"kind":"other"') });
   });
  });
 }

 for (const failure of ["no PID", "throws"] as const) {
 test(`${failure} holds its lane until recovery clears, then resumes before the next queued node`, async () => {
  await withRig(async r => {
   r.queue("40"); r.queue("41", 460);
   const spawned: string[] = [];
   let now = NOW;
   let fail = true;
   const tick = () => walk({ ...r, now: () => now, spawnRunNode: async ({ nodeId }) => {
    spawned.push(nodeId);
    if (nodeId === "40" && fail) {
     if (failure === "throws") throw new Error("spawn failed");
     return null;
    }
    return process.pid;
   } });
   await tick();
   expect(spawned).toEqual(["40"]);
   expect(r.journal.getResume(REPO, "40")?.failedStarts).toBe(0);
   await tick();
   expect(spawned).toEqual(["40"]);
   expect(r.journal.spawnsToday(NOW)).toBe(0);
   fail = false;
   now = new Date(activeRecovery(r.journal, nodeRecoveryScope(REPO, "40"))!.nextEligibleAt!);
   await tick();
   expect(spawned).toEqual(["40", "40"]);
   expect(r.journal.getWorker("40", REPO)?.status).toBe("claimed");
   expect(r.journal.listResumeQueue().map(q => q.nodeId)).toEqual(["41"]);
   r.journal.updateWorker("40", REPO, { status: "success" });
   await tick();
   expect(spawned).toEqual(["40", "40", "41"]);
   expect(r.journal.listResumeQueue()).toEqual([]);
   expect(r.journal.spawnsToday(now)).toBe(2);
  });
 });
 }
});

test("resume queue migration appends to the prior journal, preserves worker state and keeps retry counts across reopen", () => {
 const dir = mkdtempSync(join(tmpdir(), "ranger-resume-migration-"));
 const folder = join(dir, "drizzle"); mkdirSync(join(folder, "meta"), { recursive: true });
 const source = join(import.meta.dir, "../drizzle");
 const manifest = JSON.parse(readFileSync(join(source, "meta/_journal.json"), "utf8"));
 manifest.entries = manifest.entries.filter((e: { idx: number }) => e.idx < 22);
 writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify(manifest));
 for (const e of manifest.entries) copyFileSync(join(source, `${e.tag}.sql`), join(folder, `${e.tag}.sql`));
 const path = join(dir, "state.sqlite"); const sqlite = new Database(path);
 try {
  sqlite.run("CREATE TABLE ranger_legacy_roots (repo text PRIMARY KEY, root integer NOT NULL)");
  migrate(drizzle(sqlite), { migrationsFolder: folder });
  sqlite.run("INSERT INTO workers(repo,node_id,root,status,generation) VALUES('acme/widgets','40',460,'parked',7)");
  sqlite.close();
  let journal = new Journal(path);
  try {
   expect(journal.getWorker("40", REPO)).toMatchObject({ root: 460, status: "parked", generation: 7 });
   const head = journal.enqueueResume({ nodeId: "40", repo: REPO, root: 460, lane: "headless" });
   const next = journal.enqueueResume({ nodeId: "41", repo: REPO, root: 1, lane: "headless" });
   expect(journal.listResumeQueue()).toEqual([head, next]);
   expect(head.failedStarts).toBe(0);
   expect(journal.recordResumeStartFailure(head, "first error")).toBe(false);
   expect(journal.recordResumeStartFailure(head, "second error")).toBe(false);
   journal.close(); journal = new Journal(path);
   expect(journal.getResume(REPO, "40")?.failedStarts).toBe(2);
   expect(journal.recordResumeStartFailure(head, "last error")).toBe(true);
   expect(journal.listResumeQueue()).toEqual([next]);
   expect(journal.listEvents(REPO).find(e => e.kind === "resume-dropped")?.detail)
    .toBe("3 consecutive failed starts; last error: last error");
  } finally { journal.close(); }
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Node #166: `ranger serve` reads the queue head the next tick starts; the
// real walk must start that head and nothing else. Forge-read drops (a closed
// node, a merged PR) are past what the dashboard reads, so they stay out.
// A drain stops only fresh claims: with every map and the visual lane
// drained, the queue head still starts.
describe("the dashboard's queue head is the one the walk starts", () => {
 const starts = { free: "40", "walk none": "41", running: null, pause: null, cap: null, drain: "40" } as const;
 for (const scenario of ["free", "walk none", "running", "pause", "cap", "drain"] as const) {
  test(`${scenario}: ${starts[scenario] === null ? "nothing starts" : "#" + starts[scenario] + " starts"}`, async () => {
   await withRig(async r => {
    r.queue("40"); r.queue("41", 460);
    if (scenario === "walk none") r.config.maps[0].walk = "none";
    if (scenario === "running") r.journal.updateWorker("40", REPO, { status: "running", pid: process.pid });
    if (scenario === "pause") r.journal.setPaused(true);
    if (scenario === "cap") for (let i = 0; i < r.config.workers.spawnCapPerDay; i++) r.journal.recordSpawn(NOW);
    if (scenario === "drain") {
     for (const m of r.config.maps) r.journal.setMapDrained(`${m.repo}#${m.root}`, true);
     r.journal.setVisualLaneDrained(true);
    }
    const maps = servedMaps(r.config);
    const state = stateFromJournal(r.config, maps, new ServeReader(r.config, maps, r.config.state.journalPath), NOW);
    const head = state.resumeQueue.headless.head;
    if (scenario === "drain") expect(state.gates.drainedMaps).toEqual(r.config.maps.map(m => `${m.repo}#${m.root}`));
    expect(head?.starts ? head.nodeId : null).toBe(starts[scenario]);
    const spawned: string[] = [];
    await walk({ ...r, now: () => NOW, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
    expect(spawned).toEqual(head?.starts ? [head.nodeId] : []);
    const dropped = r.journal.listEvents(REPO).filter(e => e.kind === "resume-dropped").map(e => e.nodeId);
    expect(dropped).toEqual(state.resumeQueue.headless.drops.map(d => d.nodeId));
   });
  });
 }

 test("visual drain: the visual lane's queue head still starts", async () => {
  await withRig(async r => {
   r.config.maps[1].lane = "visual";
   r.worker("41", 460);
   r.journal.enqueueResume({ nodeId: "41", repo: REPO, root: 460, lane: "visual" }, NOW);
   r.journal.setVisualLaneDrained(true);
   const maps = servedMaps(r.config);
   const state = stateFromJournal(r.config, maps, new ServeReader(r.config, maps, r.config.state.journalPath), NOW);
   expect(state.gates.visualDrained).toBe(true);
   expect(state.resumeQueue.visual.head).toMatchObject({ nodeId: "41", starts: true });
   const spawned: string[] = [];
   await walk({ ...r, now: () => NOW, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["41"]);
  });
 });
});

describe("a resume queued for host load (node #297)", () => {
 const BUSY = { load: 14, cores: 10 };
 const QUIET = { load: 3, cores: 10 };
 const loadQueue = (r: ReturnType<typeof rig>, id: string, root = 1) => {
  r.worker(id, root, "failed");
  return r.journal.enqueueResume({ nodeId: id, repo: REPO, root, lane: "headless", reason: "host-load" }, NOW);
 };
 const waits = (r: ReturnType<typeof rig>) => r.journal.listEvents(REPO, 500)
  .filter(e => e.kind === "reviewed" && (e.detail ?? "").includes("waiting for a quiet host")).map(e => e.detail);

 test("waits on a busy host with no start and no failed start, one event per tick; starts once the host is quiet", async () => {
  await withRig(async r => {
   loadQueue(r, "40");
   let host = BUSY;
   const spawned: string[] = [];
   const tick = () => walk({ ...r, hostLoad: () => host, now: () => NOW,
    spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   await tick();
   await tick();
   expect(spawned).toEqual([]);
   expect(r.journal.listResumeQueue()).toMatchObject([{ nodeId: "40", failedStarts: 0, reason: "host-load" }]);
   expect(r.journal.getWorker("40", REPO)?.status).toBe("failed");
   expect(r.journal.spawnsToday(NOW)).toBe(0);
   expect(waits(r)).toEqual([
    "queued resume #40 is waiting for a quiet host: load 14.0 on 10 cores",
    "queued resume #40 is waiting for a quiet host: load 14.0 on 10 cores",
   ]);
   host = QUIET;
   await tick();
   expect(spawned).toEqual(["40"]);
   expect(r.journal.listResumeQueue()).toEqual([]);
   expect(waits(r)).toHaveLength(2);
  });
 });

 test("an operator's --when-free entry waits on a busy host too, and holds nothing behind it", async () => {
  await withRig(async r => {
   r.queue("41");
   loadQueue(r, "40");
   const spawned: string[] = [];
   const tick = (host: { load: number; cores: number }) => walk({ ...r, hostLoad: () => host, now: () => NOW,
    spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   await tick(BUSY);
   expect(spawned).toEqual([]);
   expect(r.journal.listResumeQueue().map(e => [e.nodeId, e.failedStarts])).toEqual([["41", 0], ["40", 0]]);
   expect(waits(r)).toEqual([
    "queued resume #40 is waiting for a quiet host: load 14.0 on 10 cores",
    "queued resume #41 is waiting for a quiet host: load 14.0 on 10 cores",
   ]);
   await tick(QUIET);
   expect(spawned).toEqual(["41"]);
  });
 });

 test("workers.busyLoad sets where the host counts as busy", async () => {
  await withRig(async r => {
   r.queue("41");
   r.config.workers.busyLoad = 20;
   const spawned: string[] = [];
   await walk({ ...r, hostLoad: () => BUSY, now: () => NOW,
    spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["41"]); // load 14 on 10 cores is below 20
  });
 });

 test("resume-node --when-free queues on a busy host rather than starting; a plain resume-node starts", async () => {
  await withRig(async r => {
   r.worker("40", 1, "failed");
   const spawned: string[] = [];
   const ctx = { ...r, hostLoad: () => BUSY, spawnRunNode: async ({ nodeId }: { nodeId: string }) => { spawned.push(nodeId); return process.pid; } };
   expect(await resumeNode("40", undefined, ctx, { whenFree: true })).toMatchObject({ queued: true });
   expect(spawned).toEqual([]);
   r.journal.removeResume(r.journal.listResumeQueue()[0], "resume-cancelled", "test");
   expect(await resumeNode("40", undefined, ctx)).toMatchObject({ kind: "started", pid: process.pid });
   expect(spawned).toEqual(["40"]);
  });
 });

 test("waits behind the dead-man pause like any entry, and a queued load park leaves the dead-man count alone", async () => {
  await withRig(async r => {
   loadQueue(r, "40");
   r.journal.setPaused(true);
   const spawned: string[] = [];
   await walk({ ...r, hostLoad: () => QUIET, now: () => NOW,
    spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual([]);
   expect(r.journal.listResumeQueue()).toMatchObject([{ nodeId: "40", failedStarts: 0 }]);
   expect(r.journal.deadmanCount()).toBe(0);
  });
 });

 test("ranger serve shows each entry's wait reason on a busy host, and the head once it is quiet", async () => {
  await withRig(async r => {
   loadQueue(r, "40");
   r.queue("41");
   const maps = servedMaps(r.config);
   const read = (host: { load: number; cores: number }) =>
    stateFromJournal(r.config, maps, new ServeReader(r.config, maps, r.config.state.journalPath), NOW, () => host).resumeQueue.headless;
   const busy = read(BUSY);
   expect(busy.waits).toEqual([
    { repo: REPO, nodeId: "40", reason: "waiting for a quiet host: load 14.0 on 10 cores" },
    { repo: REPO, nodeId: "41", reason: "waiting for a quiet host: load 14.0 on 10 cores" },
   ]);
   expect(busy.head).toBeNull();
   const quiet = read(QUIET);
   expect(quiet.waits).toEqual([]);
   expect(quiet.head).toMatchObject({ nodeId: "40", starts: true });
  });
 });
});

describe("workers.laneBusyLoad: each implement lane has its own busy load (node #312)", () => {
 const LOAD_25 = { load: 25, cores: 10 };
 // Map #1 is visual, map #460 headless; busy at 20, the headless lane at 30.
 const laneRig = (r: ReturnType<typeof rig>) => {
  r.config.maps[0].lane = "visual";
  r.config.workers.busyLoad = 20;
  r.config.workers.laneBusyLoad = { headless: 30 };
 };
 const queueLoad = (r: ReturnType<typeof rig>, id: string, root: number, lane: "visual" | "headless") => {
  r.worker(id, root, "failed");
  return r.journal.enqueueResume({ nodeId: id, repo: REPO, root, lane, reason: "host-load" }, NOW);
 };

 test("at load 25 a queued headless resume starts and a queued visual one, ahead of it, waits (busy at 20)", async () => {
  await withRig(async r => {
   laneRig(r);
   queueLoad(r, "40", 1, "visual");
   queueLoad(r, "41", 460, "headless");
   const spawned: string[] = [];
   await walk({ ...r, hostLoad: () => LOAD_25, now: () => NOW,
    spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["41"]);
   expect(r.journal.listResumeQueue()).toMatchObject([{ nodeId: "40", lane: "visual", failedStarts: 0 }]);
   expect(r.journal.listEvents(REPO, 500).map(e => e.detail)).toContain(
    "queued resume #40 is waiting for a quiet host: load 25.0 on 10 cores, busy at 20");
  });
 });

 test("ranger serve gates each lane's queue on that lane's busy load", async () => {
  await withRig(async r => {
   laneRig(r);
   queueLoad(r, "40", 1, "visual");
   queueLoad(r, "41", 460, "headless");
   const maps = servedMaps(r.config);
   const queues = stateFromJournal(r.config, maps, new ServeReader(r.config, maps, r.config.state.journalPath), NOW, () => LOAD_25).resumeQueue;
   expect(queues.visual.waits).toEqual([{ repo: REPO, nodeId: "40", reason: "waiting for a quiet host: load 25.0 on 10 cores, busy at 20" }]);
   expect(queues.visual.head).toBeNull();
   expect(queues.headless.waits).toEqual([]);
   expect(queues.headless.head).toMatchObject({ nodeId: "41", starts: true });
   const at31 = stateFromJournal(r.config, maps, new ServeReader(r.config, maps, r.config.state.journalPath), NOW, () => ({ load: 31, cores: 10 })).resumeQueue;
   expect(at31.headless.waits).toEqual([{ repo: REPO, nodeId: "41", reason: "waiting for a quiet host: load 31.0 on 10 cores, busy at 30" }]);
  });
 });

 test("at load 25 the walk claims a headless map's node and no node on a visual map", async () => {
  await withRig(async r => {
   laneRig(r);
   r.frontier(1, ["50"]);
   r.frontier(460, ["60"]);
   const result = await walk({ ...r, hostLoad: () => LOAD_25, now: () => NOW, spawnRunNode: async () => process.pid });
   // Both maps are one repo, so a result is told apart by what it claimed.
   expect(result.maps.flatMap(m => m.claimed)).toEqual(["60"]);
   expect(result.maps.map(m => m.hostBusy).filter(b => b !== undefined))
    .toEqual(["the host is busy (load 25.0 on 10 cores, busy at 20)"]);
  });
 });
});

test("a dependency-held map leaves an independent node eligible across ticks", async () => {
 await withRig(async r => {
  r.config.maps[1].lane = "visual";
  r.queue("40"); r.worker("41", 460);
  r.journal.enqueueResume({ nodeId: "41", repo: REPO, root: 460, lane: "visual" }, NOW);
  r.config.maps[0].reachable = "https://offline.invalid/models";
  r.config.maps[1].reachable = "https://online.invalid/models";
  const spawned: string[] = [];
  const probes: string[] = [];
  const tick = () => walk({ ...r, now: () => NOW,
   endpointProbe: async url => { probes.push(url); return url.includes("online"); },
   spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; },
  });
  await tick(); await tick();
  expect(spawned).toEqual(["41"]);
  expect(probes.filter(url => url.includes("offline"))).toHaveLength(1);
  expect(activeRecovery(r.journal, nodeRecoveryScope(REPO, "40"))).toMatchObject({ kind: "dependency", attempts: 1 });
  expect(r.journal.getWorker("40", REPO)).toMatchObject({ status: "parked", attempts: 0, pid: null });
  expect(r.journal.getWorker("41", REPO)?.pid).toBe(process.pid);
  expect(r.journal.deadmanCount()).toBe(0);
  expect(r.journal.spawnsToday(NOW)).toBe(1);
 });
});

test("when-free plus reset clears an exhausted hold before durable enqueue", async () => {
 await withRig(async r => {
  r.worker("40");
  r.journal.upsertWorker({ repo: REPO, root: 460, nodeId: "busy", status: "running", lane: "implement", pid: process.pid });
  recordRecovery(r.journal, nodeRecoveryScope(REPO, "40"), { kind: "unknown", operation: "startup", evidence: "inspect", action: "intervene" }, { now: NOW });
  expect(await resumeNode("40", undefined, r, { whenFree: true, resetRecovery: true })).toMatchObject({ queued: true });
  expect(activeRecovery(r.journal, nodeRecoveryScope(REPO, "40"))?.status).toBe("complete");
  r.journal.updateWorker("busy", REPO, { status: "success", pid: null });
  const spawned: string[] = [];
  await walk({ ...r, now: () => NOW, spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; } });
  expect(spawned).toEqual(["40"]);
  expect(r.journal.listResumeQueue()).toEqual([]);
 });
});

test("selected Pi dependency holds before supervisor spawn without map reachable while an independent node starts", async () => {
 await withRig(async r => {
  r.config.maps[1].lane = "visual";
  r.queue("40"); r.worker("41", 460);
  r.journal.enqueueResume({ nodeId: "41", repo: REPO, root: 460, lane: "visual" }, NOW);
  const spawned: string[] = [];
  const probes: string[] = [];
  const tick = () => walk({ ...r, now: () => NOW,
   nodeSelector: async map => map.root === 1 ? "pi" as const : "claude" as const,
   endpointLookup: (config, substrate) => substrate === "pi" ? modelEndpoint(config, substrate, undefined, { providers: { [config.substrates.pi.provider]: { baseUrl: "https://offline.invalid/v1" } } }) : null,
   endpointProbe: async url => { probes.push(url); return false; },
   spawnRunNode: async ({ nodeId }) => { spawned.push(nodeId); return process.pid; },
  });
  await tick(); await tick();
  expect(r.config.maps.every(map => map.reachable === undefined)).toBe(true);
  expect(spawned).toEqual(["41"]);
  expect(probes).toEqual(["https://offline.invalid/v1/models"]);
  expect(r.journal.getWorker("40", REPO)).toMatchObject({ pid: null, attempts: 0, status: "parked" });
  expect(r.journal.spawnsToday(NOW)).toBe(1);
  const live = r.journal.getWorker("41", REPO)!;
  expect(pinnedNodeSubstrate(r.journal, REPO, "41", live.generation)).toBe("claude");
  expect(pinnedNodeSubstrate(r.journal, REPO, "41", live.generation + 1)).toBeUndefined();
 });
});

describe("merge-conflict priority (node #517)", () => {
 const conflictForge = (conflicts: number[]) => ({
  getPr: async (_repo: string, iid: number) => ({ ...pr(iid), mergeState: conflicts.includes(iid) ? "conflict" : "mergeable" }),
 } as unknown as ForgePort);

 test.each([false, true])("occupied slot releases to conflict before ordinary work, restart=%s", async restart => {
  await withRig(async r => {
   r.worker("10", 1, "running");
   r.queue("20");
   r.frontier(1, ["21"]);
   r.worker("30", 460, "awaiting-merge", "implement", "awaiting-merge");
   r.journal.updateWorker("30", REPO, { prNumber: 30 });
   const spawned: string[] = [];
   const trace: string[] = [];
   let journal = r.journal;
   const ctx = () => ({ ...r, journal, github: conflictForge([30]), now: () => NOW, hostLoad: () => ({ load: 0, cores: 8 }),
    spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => { spawned.push(nodeId); return process.pid; } });
   await walk(ctx());
   expect(spawned).toEqual([]);
   trace.push("occupied: no dispatch; repair retained ahead of ordinary resume");
   expect(journal.listResumeQueue().map(q => [q.nodeId, q.reason])).toEqual([["30", "merge-conflict"], ["20", null]]);
   journal.updateWorker("10", REPO, { status: "success" });
   if (restart) { journal.close(); journal = openJournal(r.config); trace.push("reopened persisted journal"); }
   try {
    await walk(ctx());
    expect(spawned).toEqual(["30"]);
    expect(journal.getWorker("30", REPO)).toMatchObject({ status: "running", phase: "review", prNumber: 30 });
    await walk(ctx());
    expect(spawned).toEqual(["30"]);
    expect(journal.getWorker("21", REPO)).toBeNull();
    trace.push(`released: dispatched ${spawned.join(",")}; repeat tick: no duplicate; ordinary resume and fresh node wait`);
    console.info(JSON.stringify({ scenario: "conflict-priority-slot-release", restart, trace }));
   } finally { if (restart) journal.close(); }
  });
 });

 test("resolved credential identity authorizes repair when bot.identity is omitted", async () => {
  await withRig(async r => {
   r.config.bot.identity = undefined;
   r.queue("20");
   r.worker("30", 460, "awaiting-merge", "implement", "awaiting-merge");
   r.journal.updateWorker("30", REPO, { prNumber: 30 });
   const spawned: string[] = [];
   await walk({ ...r, github: conflictForge([30]), now: () => NOW, hostLoad: () => ({ load: 0, cores: 8 }),
    spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["30"]);
  });
 });

 test.each(["parked", "awaiting-merge"] as const)("a promoted operator resume (%s) keeps its request after the conflict clears", async status => {
  await withRig(async r => {
   r.worker("10", 1, "running");
   r.queue("30", 460);
   r.journal.updateWorker("30", REPO, { prNumber: 30, status, phase: status === "awaiting-merge" ? "awaiting-merge" : "review" });
   const spawned: string[] = [];
   const ctx = { ...r, now: () => NOW, hostLoad: () => ({ load: 0, cores: 8 }),
    spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => { spawned.push(nodeId); return process.pid; } };
   await walk({ ...ctx, github: conflictForge([30]) });
   expect(r.journal.listResumeQueue()[0]?.reason).toBe("merge-conflict-resume");
   r.journal.updateWorker("10", REPO, { status: "success" });
   await walk({ ...ctx, github: conflictForge([]) });
   expect(spawned).toEqual(["30"]);
  });
 });

 test("a host-load resume keeps its origin and host gate after its conflict clears", async () => {
  await withRig(async r => {
   r.worker("10", 1, "running");
   r.worker("30", 460);
   r.journal.updateWorker("30", REPO, { prNumber: 30 });
   r.journal.enqueueResume({ repo: REPO, nodeId: "30", root: 460, lane: "headless", reason: "host-load" }, NOW);
   const spawned: string[] = [];
   const reasons: unknown[] = [];
   const ctx = { ...r, now: () => NOW, hostLoad: () => ({ load: 0, cores: 8 }),
    spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => { spawned.push(nodeId); reasons.push(r.journal.getResume(REPO, nodeId)?.reason); return process.pid; } };
   await walk({ ...ctx, github: conflictForge([30]) });
   expect(r.journal.getResume(REPO, "30")?.reason).toBe("merge-conflict-host-load");
   r.journal.updateWorker("10", REPO, { status: "success" });
   await walk({ ...ctx, github: conflictForge([]) });
   expect(spawned).toEqual(["30"]);
   expect(reasons).toEqual(["host-load"]);
   expect(r.journal.listNodeEvents(REPO, "30").find(e => e.kind === "resume-started")).toBeDefined();
  });
 });

 test.each(["sweep", "desk"])("%s maintenance considers other maps' conflicts before ordinary send-backs", async mode => {
  await withRig(async r => {
   for (const [id, root] of [["20", 1], ["30", 460]] as const) {
    r.worker(id, root, "awaiting-merge", "implement", "awaiting-merge");
    r.journal.updateWorker(id, REPO, { prNumber: Number(id) });
   }
   const github = { ...conflictForge([30]), listComments: async () => [{ id: 1, author: "ivy-bot",
    body: `<!-- ranger:review round=1 sha=${"b".repeat(40)} blockers=1 majors=0 nits=0 -->` }] } as unknown as ForgePort;
   const spawned: string[] = [];
   const result = await walk({ ...r, github, maintenance: mode === "sweep" ? "sweep" : { desk: `${REPO}#1` },
    now: () => NOW, hostLoad: () => ({ load: 0, cores: 8 }),
    spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["30"]);
   expect(result.maps.flatMap(m => m.claimed)).toEqual([]);
  });
 });

 test.each(["paused", "cap"])("priority retains the %s gate", async gate => {
  await withRig(async r => {
   r.worker("30", 460, "awaiting-merge", "implement", "awaiting-merge");
   r.journal.updateWorker("30", REPO, { prNumber: 30 });
   if (gate === "paused") r.journal.setHealth("paused", "true");
   else r.config.workers.spawnCapPerDay = 0;
   const spawned: string[] = [];
   await walk({ ...r, github: conflictForge([30]), now: () => NOW, hostLoad: () => ({ load: 0, cores: 8 }),
    spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual([]);
   expect(r.journal.listResumeQueue()[0]?.reason).toBe("merge-conflict");
   expect(r.journal.listNodeEvents(REPO, "30").some(e => e.detail?.includes(gate === "paused" ? "paused" : "cap"))).toBe(true);
  });
 });

 test("queued conflicts outrank older ordinary resumes and keep FIFO against newcomers", async () => {
  await withRig(async r => {
   r.queue("20");
   for (const id of ["30", "40"]) {
    r.queue(id, 460);
    r.journal.updateWorker(id, REPO, { prNumber: Number(id) });
   }
   const spawned: string[] = [];
   const ctx = { ...r, github: conflictForge([30, 40, 50]), now: () => NOW, hostLoad: () => ({ load: 0, cores: 8 }),
    spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => { spawned.push(nodeId); return process.pid; } };
   await walk(ctx);
   expect(spawned).toEqual(["30"]);
   r.journal.updateWorker("30", REPO, { status: "success" });
   r.worker("50", 1, "awaiting-merge", "implement", "awaiting-merge");
   r.journal.updateWorker("50", REPO, { prNumber: 50 });
   await walk(ctx);
   expect(spawned).toEqual(["30", "40"]);
  });
 });

 test.each(["blocker", "claim", "substrate", "veto", "policy"])("ineligible conflict (%s) leaves capacity for ordinary work", async refused => {
  await withRig(async r => {
   r.queue("20");
   r.worker("30", 460, "awaiting-merge", "implement", "awaiting-merge");
   r.journal.updateWorker("30", REPO, { prNumber: 30 });
   if (refused === "blocker" || refused === "claim") {
    const path = join(r.dir, "data", "acme__widgets-node-30.json");
    const node = JSON.parse(readFileSync(path, "utf8"));
    if (refused === "blocker") node.blockedBy = [{ id: "99", status: "open" }];
    else node.assignees = ["someone-else"];
    writeFileSync(path, JSON.stringify(node));
   }
   if (refused === "policy") r.config.maps[1].skip.push("30");
   if (refused === "veto") r.journal.recordVeto({ nodeId: "30", repo: REPO, commentId: "99", detail: "principal refused" });
   const spawned: string[] = [];
   await walk({ ...r, github: conflictForge([30]), now: () => NOW, hostLoad: () => ({ load: 0, cores: 8 }),
    ...(refused === "substrate" ? { nodeSelector: async (map: { root: number }) => { if (map.root === 460) throw new Error("substrate unavailable"); return "claude" as const; } } : {}),
    spawnRunNode: async ({ nodeId }: SpawnRunNodeArgs) => { spawned.push(nodeId); return process.pid; } });
   expect(spawned).toEqual(["20"]);
   expect(r.journal.listNodeEvents(REPO, "30").some(e => e.detail?.includes(refused === "substrate" ? "substrate unavailable" : refused === "claim" ? "active claim" : refused))).toBe(true);
  });
 });
});

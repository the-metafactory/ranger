import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { loadConfig } from "../src/config.ts";
import type { FrontierEntry } from "../src/graph.ts";
import { openJournal, type ResumeQueueRow, type WorkerRow } from "../src/journal.ts";
import { classify, loadProbeRegistry } from "../src/route.ts";
import {
 assembleState,
 createHandler,
 ServeReader,
 servedMaps,
 stateFromJournal,
 type DashboardState,
 type MapRead,
 type ServeMap,
 type StateInputs,
} from "../src/serve.ts";
import { needsYouEntries, type ActionRunner, type NeedsYouInputs } from "../src/serve-parked.ts";
import { openDashboardPage } from "./dashboard-page.ts";
import { fakeDiscord, fixturesBin, runCli } from "./support.ts";

/**
 * Node #166 — `ranger serve` drains the visual lane (one switch) and any
 * headless map, and queues or cancels a resume, each by running the CLI verb
 * (`ranger drain`, `ranger resume-node --when-free` / `--cancel`). The
 * dashboard lists each lane's resume queue FIFO, and its head is next ahead
 * of any frontier claim, as the walk's Pass 1c starts it.
 */

const GAME = "acme/seelite";
const TOOL = "acme/ranger";
const NOW = new Date("2026-10-09T10:00:00Z");
const BIN = "/Users/someone/bin/ranger";
const CONFIG = "/Users/someone/ranger/ranger.yaml";
const PORT = 7312;
const TOKEN = "q".repeat(48);

const registry = loadProbeRegistry();
const entry = (repo: string, id: string, kind = "task"): FrontierEntry => ({
 ref: { id }, node: { id, title: `node ${id}`, kind, autonomy: "auto" },
 status: "open", assignees: [], blockedBy: [], author: "alice", typed: true,
 url: `https://github.com/${repo}/issues/${id}`,
});
const read = (repo: string, entries: FrontierEntry[]): MapRead => ({
 ok: true, readAt: "2026-10-09T09:55:00Z", source: "ranger",
 frontier: entries.map((e) => classify(e, repo, "full", registry, { botIdentity: "bot", skip: [] })),
});
const map = (repo: string, lane: "visual" | "headless", over: Partial<ServeMap> = {}): ServeMap => ({
 key: `${repo}#1`, repo, root: 1, walk: "full", lane, servedOnly: false, ...over,
});
let qid = 0;
const queued = (repo: string, nodeId: string, lane: "visual" | "headless"): ResumeQueueRow => ({
 id: ++qid, repo, nodeId, root: 1, lane, queuedAt: "2026-10-09T09:00:00Z", failedStarts: 0,
});
const worker = (over: Partial<WorkerRow>): WorkerRow => ({
 nodeId: "40", root: 1, repo: GAME, pid: null, status: "parked", attempts: 0, worktree: null,
 startedAt: "2026-10-09T08:00:00Z", finishedAt: "2026-10-09T09:00:00Z", outcome: "parked for the test",
 messageId: null, lane: "implement", generation: 1, workerPgid: null, phase: "review", prNumber: null,
 researchBaseSha: null, reviewRound: 0, verdictSha: null, verdictBlockers: 0, mergeMessageId: null,
 substrate: null, proposalCommentId: null, ...over,
});

const MAPS = [map(GAME, "visual"), map(TOOL, "headless")];
const postRequest = (path: string, body: unknown) =>
 new Request(`http://127.0.0.1:${PORT}${path}`, {
  method: "POST",
  headers: { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}`, "x-ranger-token": TOKEN, "content-type": "application/json" },
  body: JSON.stringify(body),
 });
// Each queued node has its parked row, as resume-node --when-free requires.
const inputs = (over: Partial<StateInputs> = {}): StateInputs => ({
 workers: (over.resumeQueue ?? []).map((q) => worker({ repo: q.repo, nodeId: q.nodeId })),
 maps: MAPS,
 reports: new Map([
  [MAPS[0].key, read(GAME, [entry(GAME, "10"), entry(GAME, "11")])],
  [MAPS[1].key, read(TOOL, [entry(TOOL, "20")])],
 ]),
 titles: new Map(), laneHolders: { visual: null, headless: null },
 paused: false, spawnsToday: 0, spawnCap: 10,
 vetoed: () => false, pidAlive: () => true, refreshing: false, refreshError: null, now: NOW,
 ...over,
});

const PAGE_URL = `http://127.0.0.1:${PORT}/`;
const openPageOn = (getState: () => DashboardState) => openDashboardPage({ url: PAGE_URL, fetch: createHandler({
 port: PORT, token: TOKEN, getState, refresh: () => {}, launch: () => {}, verifyGrilling: async () => null,
}) });

describe("node #166 — the resume queue on the dashboard, and its head ahead of any claim", () => {
 test("the lane heading names the held resume and its reason while the independent lane stays free", async () => {
  const reason = "review throttled until 2026-10-09T11:00:00.000Z: GitHub rate limit";
  const state = assembleState(inputs({ resumeQueue: [queued(GAME, "40", "visual")], resumeHold: () => reason }));
  expect(state.resumeQueue.visual.head).toMatchObject({ nodeId: "40", starts: false, holdsLane: true, reason });
  expect(state.maps[0].next).toMatchObject({ waiting: true, reason: expect.stringContaining("held by queued resume #40") });
  expect(state.maps[1].next).toMatchObject({ nodeId: "20", waiting: false });
  const headings = (await openPageOn(() => state)).all("h3", "next").map((h) => h.text);
  expect(headings[0]).toContain(`visual lane · held by queued resume #40 (${GAME}): ${reason}`);
  expect(headings[1]).toContain("headless lane · free");
 });

 test("each lane lists its entries FIFO; a free lane's head is next and the frontier waits behind it", () => {
  const state = assembleState(inputs({
   resumeQueue: [queued(GAME, "40", "visual"), queued(TOOL, "50", "headless"), queued(GAME, "41", "visual")],
  }));
  expect(state.resumeQueue.visual.entries.map((e) => [e.nodeId, e.position, e.key])).toEqual([["40", 1, `${GAME}#1`], ["41", 2, `${GAME}#1`]]);
  expect(state.resumeQueue.headless.entries.map((e) => [e.nodeId, e.position])).toEqual([["50", 1]]);
  expect(state.resumeQueue.visual.head).toEqual({ repo: GAME, nodeId: "40", starts: true, reason: expect.stringMatching(/ahead of any frontier claim/) });
  const [game, tool] = state.maps;
  expect(game.next).toMatchObject({ nodeId: "10", waiting: true, reason: `waits for the visual implement lane: this tick resumes queued #40 (${GAME}#1) first` });
  expect(tool.next).toMatchObject({ nodeId: "20", waiting: true, reason: expect.stringContaining("resumes queued #50") });
 });

 test("an empty queue changes nothing: the frontier claim is next", () => {
  const state = assembleState(inputs());
  expect(state.resumeQueue).toEqual({ visual: { entries: [], head: null, drops: [], waits: [] }, headless: { entries: [], head: null, drops: [], waits: [] } });
  expect(state.maps[0].next).toMatchObject({ nodeId: "10", waiting: false });
 });

 test("a held lane holds its head; the other lane's head still starts", () => {
  const holder = worker({ nodeId: "60", status: "running" });
  const state = assembleState(inputs({
   laneHolders: { visual: holder, headless: null },
   resumeQueue: [queued(GAME, "40", "visual"), queued(TOOL, "50", "headless")],
  }));
  expect(state.resumeQueue.visual.head).toMatchObject({ starts: false, reason: `waits for the visual lane, held by #60 (${GAME}#1)` });
  expect(state.resumeQueue.headless.head?.starts).toBe(true);
  expect(state.maps[0].next.reason).toContain("held by #60");
 });

 test("the dead-man pause holds every head", () => {
  const state = assembleState(inputs({ paused: true, resumeQueue: [queued(GAME, "40", "visual")] }));
  expect(state.resumeQueue.visual.head).toMatchObject({ starts: false, reason: expect.stringMatching(/dead-man paused/) });
 });

 test("a head takes a spawn: with one left, the earlier-queued head takes it and the rest wait on the cap", () => {
  const state = assembleState(inputs({
   spawnsToday: 9,
   resumeQueue: [queued(TOOL, "50", "headless"), queued(GAME, "40", "visual")],
  }));
  expect(state.resumeQueue.headless.head?.starts).toBe(true);
  expect(state.resumeQueue.visual.head).toMatchObject({ starts: false, reason: expect.stringMatching(/daily spawn cap \(10\) is spent/) });
  expect(state.maps[0].next).toMatchObject({ reason: expect.stringMatching(/spent by earlier maps this tick/) });
 });

 test("a drained visual lane still starts its queued head: a drain stops only fresh claims", () => {
  const state = assembleState(inputs({
   drains: { visual: true, maps: new Set() },
   resumeQueue: [queued(GAME, "40", "visual")],
  }));
  expect(state.resumeQueue.visual.head?.starts).toBe(true);
 });

 test("a head whose map is no longer registered starts nothing and takes no lane", () => {
  const state = assembleState(inputs({ resumeQueue: [queued("acme/gone", "70", "visual")] }));
  expect(state.resumeQueue.visual.head).toMatchObject({ starts: false, reason: expect.stringMatching(/no longer registered/) });
  expect(state.maps[0].next).toMatchObject({ nodeId: "10", waiting: false });
 });

 test("a walk: none head is dropped, holds nothing, and the entry behind it is the head", () => {
  const state = assembleState(inputs({
   maps: [map(GAME, "visual", { walk: "none" }), map("acme/arcade", "visual"), MAPS[1]],
   resumeQueue: [queued(GAME, "40", "visual"), queued("acme/arcade", "41", "visual")],
  }));
  expect(state.resumeQueue.visual.drops).toEqual([{ repo: GAME, nodeId: "40", reason: "the next tick drops it: map is walk: none" }]);
  expect(state.resumeQueue.visual.head).toMatchObject({ repo: "acme/arcade", nodeId: "41", starts: true });
 });

 test("a head whose row went back to running is dropped, as the tick drops it", () => {
  const state = assembleState(inputs({
   resumeQueue: [queued(GAME, "40", "visual"), queued(GAME, "41", "visual")],
   workers: [worker({ nodeId: "40", status: "running" }), worker({ nodeId: "41" })],
  }));
  expect(state.resumeQueue.visual.drops).toEqual([{ repo: GAME, nodeId: "40", reason: "the next tick drops it: worker row is running" }]);
  expect(state.resumeQueue.visual.head).toMatchObject({ nodeId: "41", starts: true });
 });

 test("a head whose row is missing holds the lane's queue behind it", () => {
  const state = assembleState(inputs({
   resumeQueue: [queued(GAME, "40", "visual"), queued(GAME, "41", "visual")],
   workers: [worker({ nodeId: "41" })],
  }));
  expect(state.resumeQueue.visual.head).toMatchObject({ nodeId: "40", starts: false, reason: expect.stringContaining("worker row is missing") });
  expect(state.maps[0].next).toMatchObject({ nodeId: "10", waiting: false });
 });
});

const entryInputs = (over: Partial<NeedsYouInputs> = {}): NeedsYouInputs => ({
 maps: MAPS,
 workers: [worker({})],
 events: () => [],
 labels: () => null,
 prs: () => null,
 titleOf: () => "a node",
 reviewRounds: 5,
 exists: () => true,
 ...over,
});

describe("node #166 — queue resume and cancel on a Needs-you card", () => {
 test("a parked node whose lane is held offers Queue resume", () => {
  const [e] = needsYouEntries(entryInputs({ laneHolders: { visual: { repo: GAME, nodeId: "60" } } }));
  expect(e.actions.queueResume).toEqual({ offered: true });
  expect(e.actions.cancelResume).toBe(false);
  expect(e.queued).toBeNull();
 });

 test("a waiting queue on the lane offers it too: the verb queues behind it", () => {
  const [e] = needsYouEntries(entryInputs({ resumeQueue: [queued(GAME, "41", "visual")] }));
  expect(e.actions.queueResume).toEqual({ offered: true });
 });

 test("a free lane with no queue does not: the verb would start it now, which Resume does", () => {
  const [e] = needsYouEntries(entryInputs());
  expect(e.actions.queueResume).toEqual({ offered: false, why: "the visual lane is free: Resume starts it now" });
 });

 test("a node that takes no implement lane is not queued", () => {
  const [e] = needsYouEntries(entryInputs({
   workers: [worker({ lane: "research", phase: null })],
   laneHolders: { visual: { repo: GAME, nodeId: "60" } },
  }));
  expect(e.actions.queueResume.offered).toBe(false);
 });

 test("a queued node shows its place in its lane and offers cancel, not a second queue", () => {
  const [e] = needsYouEntries(entryInputs({
   resumeQueue: [queued(GAME, "41", "visual"), queued(TOOL, "50", "headless"), queued(GAME, "40", "visual")],
  }));
  expect(e.queued).toEqual({ lane: "visual", position: 2 });
  expect(e.actions.cancelResume).toBe(true);
  expect(e.actions.queueResume).toEqual({ offered: false, why: "already queued" });
 });
});

describe("node #166 — the action handlers run the CLI verbs, and refuse with nothing run", () => {
 const post = postRequest;
 const setup = (opts: { state?: Partial<StateInputs>; entries?: Partial<NeedsYouInputs>; code?: number; configPath?: string | null } = {}) => {
  const runs: { argv: string[]; env: Record<string, string>; detached: boolean }[] = [];
  const run: ActionRunner = async (argv, env, o) => {
   runs.push({ argv, env, detached: o.detached });
   return { code: opts.code ?? 0, stderr: opts.code ? "ranger drain: no map registered for 'x'" : "" };
  };
  const handler = createHandler({
   port: PORT,
   token: TOKEN,
   getState: () => assembleState(inputs({
    ...opts.state,
    needsYou: needsYouEntries(entryInputs({ ...opts.entries, resumeQueue: opts.state?.resumeQueue })),
   })),
   refresh: () => {},
   launch: () => { throw new Error("no launch"); },
   verifyGrilling: async () => null,
   actions: {
    run,
    env: { PATH: "/usr/bin", HOME: "/Users/someone", GH_TOKEN: "ghp_machine" },
    rangerBin: BIN,
    configPath: opts.configPath === null ? undefined : (opts.configPath ?? CONFIG),
    readPr: async () => null,
    exists: () => true,
   },
  });
  return { handler, runs };
 };
 const held = { entries: { laneHolders: { visual: { repo: GAME, nodeId: "60" } } } };
 const queuedState = { state: { resumeQueue: [queued(GAME, "40", "visual")] } };

 test("queue resume runs resume-node --when-free for that map, detached, with no ambient credential and never --force", async () => {
  const { handler, runs } = setup(held);
  const res = await handler(post("/api/queue-resume", { key: `${GAME}#1`, id: "40", force: true }));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ action: "queue-resume", nodeId: "40", ok: true, code: 0 });
  expect(runs).toHaveLength(1);
  expect(runs[0].argv).toEqual([BIN, "resume-node", "40", "--map", `${GAME}#1`, "-c", CONFIG, "--when-free"]);
  expect(runs[0].detached).toBe(true);
  expect(Object.keys(runs[0].env).sort()).toEqual(["HOME", "PATH"]);
 });

 test("cancel runs resume-node --cancel for the queued entry", async () => {
  const { handler, runs } = setup(queuedState);
  const res = await handler(post("/api/cancel-resume", { key: `${GAME}#1`, id: "40" }));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ action: "cancel-resume", nodeId: "40", ok: true });
  expect(runs.map((r) => r.argv)).toEqual([[BIN, "resume-node", "40", "--map", `${GAME}#1`, "-c", CONFIG, "--cancel"]]);
 });

 test("cancel names the queue, not the card: a queued node that is no longer parked can still be cancelled", async () => {
  const { handler, runs } = setup({ ...queuedState, entries: { workers: [worker({ status: "awaiting-merge" })] } });
  expect((await handler(post("/api/cancel-resume", { key: `${GAME}#1`, id: "40" }))).status).toBe(200);
  expect(runs).toHaveLength(1);
 });

 test("drain and undrain of the visual lane run ranger drain --lane visual [--off]", async () => {
  const { handler, runs } = setup();
  expect((await handler(post("/api/drain", { lane: "visual" }))).status).toBe(200);
  expect((await handler(post("/api/drain", { lane: "visual", off: true }))).status).toBe(200);
  await handler(post("/api/drain", { lane: "visual", off: "yes" }));
  expect(runs.map((r) => r.argv)).toEqual([
   [BIN, "drain", "--lane", "visual", "-c", CONFIG],
   [BIN, "drain", "--lane", "visual", "--off", "-c", CONFIG],
   [BIN, "drain", "--lane", "visual", "-c", CONFIG],
  ]);
  expect(runs.every((r) => !r.detached && Object.keys(r.env).sort().join() === "HOME,PATH")).toBe(true);
 });

 test("drain and undrain of a headless map run ranger drain --map <key> [--off]", async () => {
  const { handler, runs } = setup();
  const res = await handler(post("/api/drain", { key: `${TOOL}#1` }));
  expect(await res.json()).toMatchObject({ action: "drain", key: `${TOOL}#1`, off: false, ok: true });
  await handler(post("/api/drain", { key: `${TOOL}#1`, off: true }));
  expect(runs.map((r) => r.argv)).toEqual([
   [BIN, "drain", "--map", `${TOOL}#1`, "-c", CONFIG],
   [BIN, "drain", "--map", `${TOOL}#1`, "--off", "-c", CONFIG],
  ]);
 });

 test("a failed verb is shown with its exit and stderr", async () => {
  const { handler } = setup({ code: 1 });
  const res = await handler(post("/api/drain", { key: `${TOOL}#1` }));
  expect(await res.json()).toMatchObject({ ok: false, code: 1, stderr: expect.stringContaining("no map registered") });
 });

 const refusals: [string, string, unknown, Parameters<typeof setup>[0]?][] = [
  ["queue resume on a free lane (the verb would start it)", "/api/queue-resume", { key: `${GAME}#1`, id: "40" }],
  ["queue resume of a node already queued", "/api/queue-resume", { key: `${GAME}#1`, id: "40" }, { ...queuedState, ...held }],
  ["queue resume of a node not parked or failed", "/api/queue-resume", { key: `${GAME}#1`, id: "40" }, { entries: { ...held.entries, workers: [worker({ status: "running" })] } }],
  ["cancel with no queued entry", "/api/cancel-resume", { key: `${GAME}#1`, id: "40" }],
  ["cancel on another map", "/api/cancel-resume", { key: `${TOOL}#1`, id: "40" }, queuedState],
  ["cancel with a non-numeric id", "/api/cancel-resume", { key: `${GAME}#1`, id: "40 --force" }, queuedState],
  ["cancel without a config path", "/api/cancel-resume", { key: `${GAME}#1`, id: "40" }, { ...queuedState, configPath: null }],
  ["a per-map drain of a visual map", "/api/drain", { key: `${GAME}#1` }],
  ["a drain of an unknown map", "/api/drain", { key: "acme/unknown#1" }],
  ["a drain of a serve-only map", "/api/drain", { key: "acme/extra#1" }, { state: { maps: [...MAPS, map("acme/extra", "headless", { servedOnly: true, walk: "none" })] } }],
  ["a drain of the headless lane as one switch", "/api/drain", { lane: "headless" }],
  ["a drain naming both a lane and a map", "/api/drain", { lane: "visual", key: `${TOOL}#1` }],
  ["a drain naming nothing", "/api/drain", {}],
  ["a drain without a config path", "/api/drain", { lane: "visual" }, { configPath: null }],
  ["a null drain body", "/api/drain", null],
 ];
 for (const [name, path, body, opts] of refusals) {
  test(`refuses: ${name}`, async () => {
   const { handler, runs } = setup(opts);
   const res = await handler(post(path, body));
   expect(res.status).toBeGreaterThanOrEqual(400);
   expect(((await res.json()) as { error?: unknown }).error).toBeString();
   expect(runs).toHaveLength(0);
  });
 }

 test("Needs you hides queued nodes and shows an empty state when all are queued", async () => {
  const shown = async (...waiting: string[]) => {
   const workers = [worker({ nodeId: "40" }), worker({ nodeId: "41" })];
   const resumeQueue = waiting.map((id) => queued(GAME, id, "visual"));
   const page = await openPageOn(() => assembleState(inputs({ workers, resumeQueue, needsYou: needsYouEntries(entryInputs({ workers, resumeQueue })) })));
   return { ids: page.all("span", "needsyou").map((s) => s.text).filter((text) => /^#\d+ $/.test(text)), text: page.text("needsyou") };
  };
  expect((await shown()).ids).toEqual(["#40 ", "#41 "]);
  expect((await shown("40")).ids).toEqual(["#41 "]);
  expect((await shown("40", "41")).text).toBe("Nothing needs your attention.");
 });

 describe("the page's drain and queue controls", () => {
  const open = async (opts: Parameters<typeof setup>[0], answer = true) => {
   const { handler, runs } = setup(opts);
   const page = await openDashboardPage({ url: PAGE_URL, fetch: handler, confirm: () => answer });
   return { page, argvs: () => runs.map((r) => r.argv) };
  };
  const sent = (path: string, body: unknown) => [{ method: "POST", path, token: TOKEN, body }];
  const visualOnly = { maps: [MAPS[0]] };
  const toolOnly = { maps: [MAPS[1]], drains: { visual: true, maps: new Set([MAPS[1].key]) } };

  test("Drain asks, then drains the visual lane", async () => {
   const { page, argvs } = await open({ state: visualOnly });
   await page.click("Drain", "next");
   expect(page.confirms).toEqual(["Drain the visual lane: no new implement claims on any visual map?\n\nRuns ranger drain --lane visual. Sweeps, the merge desk and queued resumes keep running either way."]);
   expect(page.actions).toEqual(sent("/api/drain", { lane: "visual", off: false }));
   expect(argvs()).toEqual([[BIN, "drain", "--lane", "visual", "-c", CONFIG]]);
   expect(page.text("msg")).toBe("ranger drain --lane visual ran.");
  });

  test("a drained lane and a drained headless map say so and each offer Undrain", async () => {
   const { page } = await open({ state: toolOnly });
   expect(page.all("h3", "next")[0].text).toContain("DRAINED: no new implement claims on any visual map (ranger drain --lane visual --off)");
   expect(page.text("next")).toContain("map #1 · DRAINED");
   expect(page.all("button", "next").filter((b) => b.text === "Undrain").map((b) => b.title)).toEqual([
    "ranger drain --lane visual --off", `ranger drain --map ${TOOL}#1 --off`,
   ]);
  });

  test("Undrain lifts one headless map's drain", async () => {
   const { page, argvs } = await open({ state: { ...toolOnly, drains: { visual: false, maps: new Set([MAPS[1].key]) } } });
   await page.click("Undrain", "next");
   expect(page.confirms[0]).toStartWith(`Lift the drain on ${TOOL}#1: no new claims on this map?`);
   expect(page.actions).toEqual(sent("/api/drain", { key: `${TOOL}#1`, off: true }));
   expect(argvs()).toEqual([[BIN, "drain", "--map", `${TOOL}#1`, "--off", "-c", CONFIG]]);
  });

  test("a drain that fails shows its exit code and stderr", async () => {
   const { page } = await open({ state: visualOnly, code: 1 });
   await page.click("Drain", "next");
   expect(page.text("msg")).toBe("ranger drain --lane visual failed (exit 1): see its error below.");
   expect(page.text("out")).toBe("ranger drain: no map registered for 'x'");
  });

  test("Queue resume queues the parked node", async () => {
   const { page, argvs } = await open(held);
   await page.click("Queue resume", "needsyou");
   expect(page.actions).toEqual(sent("/api/queue-resume", { key: `${GAME}#1`, id: "40" }));
   expect(argvs()).toEqual([[BIN, "resume-node", "40", "--map", `${GAME}#1`, "-c", CONFIG, "--when-free"]]);
   expect(page.text("msg")).toBe("queue-resume #40 ran.");
  });

  test("a queued resume shows its place, and Cancel asks before it drops it", async () => {
   const { page, argvs } = await open(queuedState);
   expect(page.text("next")).toContain(`1st in the visual resume queue · ${GAME}#1 · queued `);
   await page.click("Cancel", "next");
   expect(page.confirms).toEqual([`Cancel the queued resume of #40 (${GAME}#1)?`]);
   expect(page.actions).toEqual(sent("/api/cancel-resume", { key: `${GAME}#1`, id: "40" }));
   expect(argvs()).toEqual([[BIN, "resume-node", "40", "--map", `${GAME}#1`, "-c", CONFIG, "--cancel"]]);
  });

  test("a declined drain or cancel sends nothing", async () => {
   const { page, argvs } = await open({ state: { ...visualOnly, ...queuedState.state } }, false);
   await page.click("Drain", "next");
   await page.click("Cancel", "next");
   expect(page.confirms).toHaveLength(2);
   expect(page.actions).toEqual([]);
   expect(argvs()).toEqual([]);
  });
 });
});

/** A ranger.yaml with GAME on the visual lane (it has a probe) and TOOL headless, a journal, and the CLI's fixtures. */
function rig() {
 const dir = mkdtempSync(join(tmpdir(), "ranger-serve-queue-"));
 const discord = fakeDiscord();
 const configPath = join(dir, "ranger.yaml");
 writeFileSync(configPath, stringify({
  version: 1,
  maps: [GAME, TOOL].map((repo) => ({
   repo, root: 1, walk: "full",
   commands: { test: "bun test", ...(repo === GAME ? { probe: "npm run probe:gpu" } : {}) },
   discord: { tokenEnv: "RANGER_DISCORD_TOKEN", channelId: "1234567890" },
  })),
  auth: { defaultWriteTokenEnv: "RANGER_WRITE_TEST" }, bot: { identity: "ivy-bot" },
  state: { journalPath: join(dir, "journal.sqlite") }, workers: { spawnCapPerDay: 10 },
 }));
 const config = loadConfig(configPath).config;
 const journal = openJournal(config);
 const data = join(dir, "data");
 mkdirSync(data);
 const graph = join(dir, "graph.json");
 writeFileSync(graph, JSON.stringify({ nodes: {}, decisions: [] }));
 const env = {
  ...process.env, PATH: `${fixturesBin}:${process.env.PATH ?? ""}`, FAKE_SOMA_DIR: data, FAKE_SOMA_STATE: graph,
  RANGER_WRITE_TEST: "ghp_write", RANGER_NO_SPAWN: "1", RANGER_DISCORD_TOKEN: "test",
  RANGER_DISCORD_API_BASE: `http://127.0.0.1:${discord.port}`, RANGER_DISCORD_ALLOW_TEST_OVERRIDE: "1", RANGER_DISCORD_MIN_INTERVAL_MS: "5",
 };
 const maps = servedMaps(config);
 const reader = new ServeReader(config, maps, config.state.journalPath);
 const state = (): DashboardState => stateFromJournal(config, maps, reader, NOW);
 // The real CLI stands in for ~/bin/ranger: the action's argv after the binary, run as-is.
 const run: ActionRunner = async (argv) => {
  const out = await runCli(argv.slice(1), env);
  return { code: out.code, stderr: out.stderr };
 };
 // A frozen state is the page's read, stale by the time the verb runs.
 let frozen: DashboardState | null = null;
 const handler = createHandler({
  port: PORT, token: TOKEN, getState: () => frozen ?? state(), refresh: () => {},
  launch: () => { throw new Error("no launch"); }, verifyGrilling: async () => null,
  actions: { run, env, rangerBin: BIN, configPath, readPr: async () => null, exists: () => true },
 });
 const post = (path: string, body: unknown) => handler(postRequest(path, body));
 const freeze = () => { frozen = state(); };
 // Parked implement rows on the game map, in review: each one a resume would take the visual lane for.
 const parkWorkers = (...ids: string[]) => {
  for (const id of ids) {
   journal.upsertWorker({ nodeId: id, repo: GAME, root: 1, status: "parked", lane: "implement", phase: "review", finishedAt: "2026-10-09T09:00:00Z" });
  }
 };
 return { config, journal, state, post, freeze, parkWorkers, close() { journal.close(); discord.stop(); rmSync(dir, { recursive: true, force: true }); } };
}

describe("node #166 — through the real CLI: the same effect as the verb, or an error and no change", () => {
 test("drain and undrain the visual lane and a headless map; the dashboard reads them back", async () => {
  const r = rig();
  try {
   expect(await (await r.post("/api/drain", { lane: "visual" })).json()).toMatchObject({ ok: true, code: 0 });
   expect(r.journal.isVisualLaneDrained()).toBe(true);
   expect(r.state().gates.visualDrained).toBe(true);
   expect(await (await r.post("/api/drain", { key: `${TOOL}#1` })).json()).toMatchObject({ ok: true });
   expect(r.journal.isMapDrained(`${TOOL}#1`)).toBe(true);
   expect(r.state().gates.drainedMaps).toEqual([`${TOOL}#1`]);
   await r.post("/api/drain", { lane: "visual", off: true });
   await r.post("/api/drain", { key: `${TOOL}#1`, off: true });
   expect(r.journal.isVisualLaneDrained()).toBe(false);
   expect(r.journal.isMapDrained(`${TOOL}#1`)).toBe(false);
   expect(r.journal.listEvents().filter((e) => e.kind === "drain")).toHaveLength(4);
  } finally { r.close(); }
 });

 test("a queued node shows its place; cancel drops it; a cancel the verb refuses shows its error and changes nothing", async () => {
  const r = rig();
  try {
   r.parkWorkers("40", "41");
   const first = r.journal.enqueueResume({ nodeId: "41", repo: GAME, root: 1, lane: "visual" }, NOW);
   r.journal.enqueueResume({ nodeId: "40", repo: GAME, root: 1, lane: "visual" }, NOW);
   const state = r.state();
   expect(state.resumeQueue.visual.entries.map((e) => e.nodeId)).toEqual(["41", "40"]);
   expect(state.needsYou.find((e) => e.nodeId === "40")?.queued).toEqual({ lane: "visual", position: 2 });

   const cancelled = await (await r.post("/api/cancel-resume", { key: `${GAME}#1`, id: "40" })).json();
   expect(cancelled).toMatchObject({ ok: true, code: 0 });
   expect(r.journal.listResumeQueue().map((e) => e.nodeId)).toEqual(["41"]);

   // A cancel naming no entry is refused here, with nothing run.
   expect((await r.post("/api/cancel-resume", { key: `${GAME}#1`, id: "40" })).status).toBe(404);

   // The verb is the backstop: the page read the entry, but it is gone when the verb runs.
   r.freeze();
   r.journal.removeResume(first, "resume-dropped", "dropped under the page");
   const before = r.journal.listEvents().length;
   const raced = await r.post("/api/cancel-resume", { key: `${GAME}#1`, id: "41" });
   expect(raced.status).toBe(200);
   expect(await raced.json()).toMatchObject({ ok: false, code: 1, stderr: expect.stringContaining("no unique queued resume for node 41") });
   expect(r.journal.listResumeQueue()).toEqual([]);
   expect(r.journal.listEvents()).toHaveLength(before);
  } finally { r.close(); }
 });

 test("queue resume behind a waiting queue queues it FIFO, as resume-node --when-free does", async () => {
  const r = rig();
  try {
   r.parkWorkers("40", "41");
   r.journal.enqueueResume({ nodeId: "41", repo: GAME, root: 1, lane: "visual" }, NOW);
   const res = await (await r.post("/api/queue-resume", { key: `${GAME}#1`, id: "40" })).json();
   expect(res).toMatchObject({ ok: true, code: 0 });
   expect(r.journal.listResumeQueue("visual").map((e) => e.nodeId)).toEqual(["41", "40"]);
   expect(r.state().needsYou.find((e) => e.nodeId === "40")?.actions.cancelResume).toBe(true);
  } finally { r.close(); }
 });
});

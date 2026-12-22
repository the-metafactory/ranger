import { loadConfig } from "../src/config.ts";
import { recordPlacementRefusal } from "../src/remote-test/placement.ts";
import { workerScopeId } from "../src/remote-test/worker-ledger.ts";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { FrontierEntry } from "../src/graph.ts";
import { Journal } from "../src/journal.ts";
import type { WorkerRow } from "../src/journal.ts";
import { classify, loadProbeRegistry } from "../src/route.ts";
import type { RangerConfig } from "../src/config.ts";
import { encodeForgeRef, parseForgeRef } from "../src/forge-ref.ts";
import {
 assertReadOnlyTokens,
 assembleState,
 buildNowArgv,
 childEnv,
 runVerb,
 servedMaps,
 createHandler,
 launchPlan,
 type MapRead,
 ServeReader,
 stateFromJournal,
 type ServeMap,
 type StateInputs,
} from "../src/serve.ts";
import { selectCandidates } from "../src/walk.ts";
import { awaitingMergeEntries, needsYouEntries } from "../src/serve-parked.ts";
import { approvalVersion } from "../src/approval-spec.ts";
import { REX_BIN } from "../src/launch.ts";
import { openDashboardPage } from "./dashboard-page.ts";

/**
 * #37 — `ranger serve`: the state the dashboard shows, the launch it may make,
 * and every request it must refuse. No network, no window: the launcher is
 * injected and recorded.
 */

const REPO = "acme/widgets";
const registry = loadProbeRegistry();

const entry = (
 id: string,
 kind: string,
 autonomy = "propose",
 title = `node ${id}`,
): FrontierEntry => ({
 ref: { id },
 node: { id, title, kind, autonomy },
 status: "open",
 assignees: [],
 blockedBy: [],
 author: "jcfischer",
 url: `https://github.com/${REPO}/issues/${id}`,
 typed: true,
});

const walked: ServeMap = {
 key: `${REPO}#1`,
 repo: REPO,
 root: 1,
 walk: "full",
 lane: "headless",
 servedOnly: false,
 localCheckout: "/Users/someone/acme",
};

const classified = (entries: FrontierEntry[], skip: string[] = []) =>
 entries.map((e) =>
  classify(e, REPO, "full", registry, { botIdentity: "bot", skip }),
 );

const report = (entries: FrontierEntry[], skip: string[] = []): MapRead => ({
 ok: true,
 frontier: classified(entries, skip),
 readAt: "2026-10-03T10:00:00Z",
 source: "ranger",
});

const worker = (over: Partial<WorkerRow>): WorkerRow => ({
 nodeId: "50",
 root: 1,
 repo: REPO,
 pid: 111,
 status: "running",
 attempts: 0,
 worktree: "/tmp/wt",
 startedAt: "2026-10-03T10:00:00Z",
 finishedAt: null,
 outcome: null,
 messageId: null,
 lane: "implement",
 generation: 1,
 workerPgid: null,
 phase: "review",
 prNumber: 12,
 researchBaseSha: null,
 reviewRound: 1,
 verdictSha: null,
 verdictBlockers: null,
 mergeMessageId: null,
 substrate: null,
 proposalCommentId: null,
 parkReason: null,
 ...over,
});

const FRONTIER = [
 entry("10", "task"),
 entry("11", "task"),
 entry("12", "grilling"),
 entry("13", "grilling"),
 entry("14", "task"),
];

const inputs = (over: Partial<StateInputs> = {}): StateInputs => ({
 maps: [walked],
 reports: new Map([[walked.key, report(FRONTIER, ["11"])]]),
 titles: new Map([[`${REPO}#50`, "the running one"]]),
 workers: [],
 laneHolders: { visual: null, headless: null },
 paused: false,
 spawnsToday: 0,
 spawnCap: 10,
 vetoed: () => false,
 pidAlive: () => true,
 refreshing: false,
 refreshError: null,
 now: new Date("2026-10-03T10:05:00Z"),
 ...over,
});

describe("#37 — the state the dashboard shows", () => {
 test("failed #500 and human-blocked #640 stay in Needs you, outside fresh work and Build now", async () => {
  const workers = [
   worker({ nodeId: "500", status: "failed", outcome: "tests failed" }),
   worker({ nodeId: "640", status: "parked", outcome: "principal must choose the mouse-sensitivity range" }),
  ];
  const needsYou = needsYouEntries({ maps: [walked], workers, events: () => [], labels: () => [], prs: () => null,
   titleOf: (_repo, id) => `node ${id}`, reviewRounds: 2, exists: () => true });
  const state = assembleState(inputs({ workers, needsYou,
   reports: new Map([[walked.key, report([entry("500", "task"), entry("640", "task"), entry("641", "task"), entry("642", "task")])]]) }));
  expect(state.maps[0].next.nodeId).toBe("641");
  expect(state.maps[0].queued.map(n => n.id)).toEqual(["642"]);
  expect(state.maps[0].autonomous.map(n => n.id)).toEqual(["641", "642"]);
  expect(state.needsYou.map(n => n.nodeId)).toEqual(["500", "640"]);
  expect(state.needsYou[1].reason.detail).toContain("mouse-sensitivity");
  for (const row of state.needsYou) {
   expect(row.actions.resume).toBe(true);
   expect(row.actions.session.offered).toBe(true);
  }
  let builds = 0;
  const handler = createHandler({ port: 7311, token: "test-token", getState: () => state, refresh: () => {},
   launch: () => {}, verifyGrilling: async () => null,
   buildNow: { command: () => [], runVerb: async () => { builds++; return { code: 0, tail: "" }; } } });
  for (const id of ["500", "640"]) {
   const response = await handler(new Request("http://127.0.0.1:7311/api/build-now", { method: "POST",
    body: JSON.stringify({ key: walked.key, id, dryRun: true }), headers: { "Content-Type": "application/json", "x-ranger-token": "test-token" } }));
   expect(response.status).toBe(409);
   expect(await response.text()).toMatch(/resume-node.*Resume/i);
  }
  expect(builds).toBe(0);
 });

 test("a held row in another repo does not hold an equal node id; a different map root cannot reclaim it", () => {
  const otherRepo = worker({ nodeId: "10", repo: "other/widgets", status: "parked" });
  expect(assembleState(inputs({ workers: [otherRepo] })).maps[0].next.nodeId).toBe("10");
  const otherRoot = worker({ nodeId: "10", root: 460, status: "parked" });
  expect(assembleState(inputs({ workers: [otherRoot] })).maps[0].next.nodeId).toBe("14");
 });

 test("held candidates leave lane, veto, drain, pause and cap gates in force", () => {
  const base = inputs({ workers: [worker({ nodeId: "10", status: "failed" })] });
  expect(assembleState(base).maps[0].next.nodeId).toBe("14");
  const heldLane = assembleState({ ...base, laneHolders: { visual: null, headless: worker({}) } }).maps[0];
  expect(heldLane.next).toMatchObject({ nodeId: "14", waiting: true });
  for (const over of [
   { paused: true },
   { spawnsToday: 10 },
   { drains: { visual: false, maps: new Set([walked.key]) } },
   { vetoed: (id: string) => id === "14" },
  ]) expect(assembleState({ ...base, ...over }).maps[0].next.nodeId).toBeUndefined();
 });

 test("with no spawn cap the dashboard carries a null cap and still names the next claim past any count", () => {
  const uncapped = assembleState(inputs({ spawnsToday: 40, spawnCap: Number.POSITIVE_INFINITY }));
  expect(uncapped.gates.spawnCap).toBeNull();
  expect(JSON.parse(JSON.stringify(uncapped)).gates.spawnCap).toBeNull();
  expect(uncapped.maps[0].next.nodeId).toBe("10");
  expect(uncapped.maps[0].next).toEqual(assembleState(inputs()).maps[0].next);
  const capped = assembleState(inputs({ spawnsToday: 40, spawnCap: 10 }));
  expect(capped.gates.spawnCap).toBe(10);
  expect(capped.maps[0].next).toEqual({ waiting: false, reason: "daily spawn cap reached (40/10)" });
 });

 test("autonomous nodes are the walkable ones; a skipped node is not among them", () => {
  const map = assembleState(inputs()).maps[0];
  expect(map.autonomous.map((n) => n.id)).toEqual(["10", "14"]);
 });

 test("grillings are every grilling on the frontier, launchable with a checkout", () => {
  const map = assembleState(inputs()).maps[0];
  expect(map.grillings.map((g) => [g.id, g.launchable])).toEqual([
   ["12", true],
   ["13", true],
  ]);
  const bare = assembleState(
   inputs({ maps: [{ ...walked, localCheckout: undefined }] }),
  ).maps[0];
  expect(bare.grillings[0].launchable).toBe(false);
  expect(bare.grillings[0].why).toMatch(/localCheckout/);
 });

 test("decisions are the escalated nodes that are not grillings: approve tasks, decisions, prototypes", () => {
  const frontier = [...FRONTIER, entry("20", "task", "approve"), entry("21", "decision"), entry("22", "prototype"), entry("23", "task", "auto")];
  const map = assembleState(inputs({ reports: new Map([[walked.key, report(frontier)]]) })).maps[0];
  expect(map.decisions.map((d) => [d.id, d.kind, d.autonomy])).toEqual([
   ["20", "task", "approve"],
   ["21", "decision", "propose"],
   ["22", "prototype", "propose"],
  ]);
  expect(map.decisions[0].reason).toMatch(/approve/);
  // Walkable work and grillings are listed elsewhere, never twice.
  expect(map.autonomous.map((n) => n.id)).toEqual(["10", "11", "14", "23"]);
  expect(map.grillings.map((g) => g.id)).toEqual(["12", "13"]);
 });

 test("the queue behind next is the rest of the implement nodes in walk order, vetoed ones left out", () => {
  const frontier = [entry("30", "task"), entry("31", "task"), entry("32", "build"), entry("33", "task")];
  const map = assembleState(
   inputs({ reports: new Map([[walked.key, report(frontier)]]), vetoed: (id) => id === "32" }),
  ).maps[0];
  expect(map.next.nodeId).toBe("30");
  expect(map.queued.map((n) => n.id)).toEqual(["31", "33"]);
  // While the lane is held, next is the node that waits for it; the queue still follows it.
  const held = assembleState(
   inputs({
    reports: new Map([[walked.key, report(frontier)]]),
    laneHolders: { visual: null, headless: worker({ repo: "acme/other", nodeId: "99", status: "running" }) },
   }),
  ).maps[0];
  expect([held.next.nodeId, held.next.waiting]).toEqual(["30", true]);
  expect(held.queued.map((n) => n.id)).toEqual(["31", "32", "33"]);
 });

 test("next is what the tick would take: the same selection walk makes", () => {
  const frontier = classified(FRONTIER, ["11"]);
  const tick = selectCandidates(frontier, false);
  const tickFirst = [...tick.implement, ...tick.research][0];
  expect(assembleState(inputs()).maps[0].next.nodeId).toBe(tickFirst.id);
 });


 describe("Merge now on an awaiting-merge job", () => {
  const SHA = "4b2109fa".padEnd(40, "0");
  const TOKEN = "m".repeat(48);
  const open = async (answer: boolean) => {
   const workers = [worker({ status: "awaiting-merge" })];
   const awaitingMerge = awaitingMergeEntries({
    maps: [walked], workers, events: () => [], labels: () => [], titleOf: () => "the waiting one", reviewRounds: 2, exists: () => true,
    prs: () => ({ number: 12, url: `https://github.com/${REPO}/pull/12`, state: "open", merged: false, draft: false,
     headSha: SHA, mergeable: true, ci: "green", readAt: "2026-10-03T10:04:00Z" }),
   });
   const runs: string[][] = [];
   const handler = createHandler({
    port: 7311, token: TOKEN, getState: () => assembleState(inputs({ workers, awaitingMerge })), refresh: () => {},
    launch: () => { throw new Error("no launch"); }, verifyGrilling: async () => null,
    actions: {
     run: async (argv) => (runs.push(argv), { code: 0, stderr: "" }), env: {}, rangerBin: "/r", configPath: "/c",
     readPr: async () => awaitingMerge[0].pr?.view ?? null, exists: () => true,
    },
   });
   const page = await openDashboardPage({ url: "http://127.0.0.1:7311/", fetch: handler, confirm: () => answer });
   return { page, runs };
  };

  test("confirmed, it sends one merge request with the pinned head and the page token", async () => {
   const { page, runs } = await open(true);
   await page.click("Merge now", "current");
   expect(page.confirms).toEqual([
    `Squash-merge PR #12 on ${REPO} at head ${SHA}?\n\n` +
     "The merge desk's gate is checked first (CI, mergeable, base, sage review and probes at this head); the merge is refused unless it passes. " +
     "It runs under gh's configured login: the machine account's GH_TOKEN, GITHUB_TOKEN and GH_CONFIG_DIR are stripped, but the account itself is not checked. " +
     "Then the map's merge desk runs at once and starts the close; check that the node closed (a failed spawn or a refused close leaves it open).",
   ]);
   expect(page.actions).toEqual([{ method: "POST", path: "/api/merge", token: TOKEN, body: { key: walked.key, id: "50", sha: SHA } }]);
   expect(runs).toContainEqual(["gh", "pr", "merge", "12", "--repo", REPO, "--squash", "--match-head-commit", SHA]);
   expect(page.text("msg")).toBe("merge #50 ran; the merge desk started its close.");
   expect(page.text("current")).toContain("merge #50: exit 0");
  });

  test("declined, it sends nothing", async () => {
   const { page, runs } = await open(false);
   await page.click("Merge now", "current");
   expect(page.confirms).toHaveLength(1);
   expect(page.actions).toEqual([]);
   expect(runs).toEqual([]);
  });
 });

 test("serve imports no graph write, directly or through another module", async () => {
  const seen = new Set<string>();
  const src = join(import.meta.dir, "..", "src");
  const visit = (file: string) => {
   if (seen.has(file)) return;
   seen.add(file);
   const source = readFileSync(file, "utf8");
   for (const m of source.matchAll(/from "(\.{1,2}\/[\w./-]+\.ts)"/g)) {
    visit(join(dirname(file), m[1]));
   }
  };
  visit(join(src, "serve.ts"));
  const local = [...seen].map((f) => f.slice(src.length + 1));
  expect(local).toContain("frontier-cache.ts");
  // Node #54: the "Needs you" actions are walked too, and import no write either.
  expect(local).toContain("serve-parked.ts");
  // worker-log.ts only names a log file's path (ranger issue #229: the session prompt cites it); it reaches no graph.
  const evidenceModules = new Set([
   "worker-log.ts",
   "remote-test/worker-request.ts",
   "remote-test/worker-contract.ts",
   "remote-test/worker-ledger.ts",
   "remote-test/worker-pass-receipt.ts",
  ]);
  expect(local.filter(f => !evidenceModules.has(f) && /graph-write|walk|sweep|worker|implement/.test(f))).toEqual([]);
  const ts = await import("typescript");
  const file = join(src, "serve-placement.ts");
  const placement = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  const imports = new Set<string>();
  for (const statement of placement.statements) {
   if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
   const path = statement.moduleSpecifier.text;
   if (!path.startsWith("./remote-test/")) continue;
   const clause = statement.importClause;
   const bindings = clause?.namedBindings;
   if (clause?.name || !bindings || !ts.isNamedImports(bindings) || !bindings.elements.length) {
    throw Error(`Expected named imports from ${path}`);
   }
   for (const binding of bindings.elements) imports.add(`${path}#${(binding.propertyName ?? binding.name).text}`);
  }
  expect(imports).toEqual(new Set([
   "./remote-test/placement.ts#listPlacementObservations",
   "./remote-test/placement-evidence.ts#placementEvidence",
   "./remote-test/worker-ledger.ts#workerScopeId",
  ]));
 });

 test("an earlier map's implement claim takes the lane for a later map in the same tick", () => {
  const second: ServeMap = { ...walked, key: `${REPO}#2`, root: 2 };
  const state = assembleState(
   inputs({
    maps: [walked, second],
    reports: new Map([
     [walked.key, report(FRONTIER, ["11"])],
     [second.key, report(FRONTIER, ["11"])],
    ]),
   }),
  );
  expect(state.maps[0].next).toMatchObject({ nodeId: "10", waiting: false });
  expect(state.maps[1].next).toMatchObject({ nodeId: "10", waiting: true });
  expect(state.maps[1].next.reason).toMatch(/this tick claims #10/);
 });

 test("an earlier map's claims count against the shared daily cap", () => {
  const second: ServeMap = { ...walked, key: `${REPO}#2`, root: 2 };
  const state = assembleState(
   inputs({
    maps: [walked, second],
    reports: new Map([
     [walked.key, report(FRONTIER, ["11"])],
     [second.key, report(FRONTIER, ["11"])],
    ]),
    spawnsToday: 9,
   }),
  );
  expect(state.maps[0].next.nodeId).toBe("10");
  expect(state.maps[1].next.nodeId).toBeUndefined();
  expect(state.maps[1].next.reason).toMatch(/spent by earlier maps/);
 });

 test("resource lanes select independently while sibling maps share capacity", () => {
  const visual: ServeMap = { ...walked, key: "acme/game#1", repo: "acme/game", lane: "visual" };
  const sibling: ServeMap = { ...visual, key: "acme/game#2", root: 2 };
  const state = assembleState(inputs({
   maps: [visual, walked, sibling],
   reports: new Map([visual, walked, sibling].map((m) => [m.key, report(FRONTIER)])),
  }));
  expect(state.maps.map((m) => [m.lane, m.next.nodeId, m.next.waiting])).toEqual([
   ["visual", "10", false], ["headless", "10", false], ["visual", "10", true],
  ]);
  expect(state.maps[2].next.reason).toMatch(/visual implement lane.*this tick claims #10/);
 });

 test("both held lanes name their own holder and waiting node", () => {
  const visual: ServeMap = { ...walked, key: "acme/game#1", repo: "acme/game", lane: "visual" };
  const game = worker({ repo: visual.repo, nodeId: "60" });
  const tool = worker({});
  const state = assembleState(inputs({
   maps: [visual, walked],
   reports: new Map([visual, walked].map((m) => [m.key, report(FRONTIER)])),
   workers: [game, tool], laneHolders: { visual: game, headless: tool },
  }));
  expect(state.gates.laneHolders.visual?.nodeId).toBe("60");
  expect(state.gates.laneHolders.headless?.nodeId).toBe("50");
  expect(state.maps[0].next).toMatchObject({ nodeId: "10", waiting: true });
  expect(state.maps[0].next.reason).toMatch(/visual implement lane.*#60/);
  expect(state.maps[1].next.reason).toMatch(/headless implement lane.*#50/);
 });

 test("a running job holding a lane assembles state and names the job as holder", () => {
  const visual: ServeMap = { ...walked, key: "acme/game#1", repo: "acme/game", lane: "visual" };
  const job = { nodeId: "job:daily-short", repo: "ranger:job", root: 3, status: "running", job: "daily-short" };
  const state = assembleState(inputs({
   maps: [visual, walked],
   reports: new Map([visual, walked].map((m) => [m.key, report(FRONTIER)])),
   laneHolders: { visual: job, headless: null },
  }));
  expect(state.gates.laneHolders.visual).toMatchObject({ nodeId: "job:daily-short", repo: "ranger:job", root: 3 });
  expect(state.maps[0].next.waiting).toBe(true);
  expect(state.maps[0].next.reason).toMatch(/visual implement lane.*job:daily-short/);
  expect(state.maps[1].next).toMatchObject({ nodeId: "10", waiting: false });
 });

 test("a held visual lane leaves headless free; the cap is shared", () => {
  const visual: ServeMap = { ...walked, key: "acme/game#1", repo: "acme/game", lane: "visual" };
  const game = worker({ repo: visual.repo, nodeId: "60" });
  const state = assembleState(inputs({
   maps: [visual, walked],
   reports: new Map([visual, walked].map((m) => [m.key, report(FRONTIER)])),
   workers: [game], laneHolders: { visual: game, headless: null }, spawnsToday: 9,
  }));
  expect(state.maps[0].next.waiting).toBe(true);
  expect(state.maps[1].next).toMatchObject({ nodeId: "10", waiting: false });
  const capped = assembleState(inputs({
   maps: [{ ...visual, lane: "visual" }, walked],
   reports: new Map([visual, walked].map((m) => [m.key, report(FRONTIER)])), spawnsToday: 9,
  }));
  expect(capped.maps[0].next.waiting).toBe(false);
  expect(capped.maps[1].next.nodeId).toBeUndefined();
  expect(capped.maps[1].next.reason).toMatch(/spent by earlier maps/);
 });

 test("a held lane with its head vetoed names no waiting node", () => {
  const holder = worker({});
  const map = assembleState(
   inputs({ laneHolders: { visual: null, headless: holder }, workers: [holder], vetoed: (id) => id === "10" }),
  ).maps[0];
  expect(map.next.nodeId).toBeUndefined();
 });

 test("a held lane names the holder, and the first implement node waits for it", () => {
  const holder = worker({});
  const map = assembleState(inputs({ laneHolders: { visual: null, headless: holder }, workers: [holder] })).maps[0];
  expect(map.next.nodeId).toBe("10");
  expect(map.next.reason).toMatch(/#50/);
  expect(map.next.waiting).toBe(true);
 });

 test("a vetoed node is never next, and the tick does not reach past it", () => {
  // walk takes at most one implement node, then drops a vetoed one: with #10
  // vetoed it claims no implement node this tick rather than #14.
  const map = assembleState(inputs({ vetoed: (id) => id === "10" })).maps[0];
  expect(map.next.nodeId).toBeUndefined();
  expect(map.next.reason).toMatch(/#10.*veto/);
 });

 test("the gates come before any candidate", () => {
  const paused = assembleState(inputs({ paused: true })).maps[0].next;
  expect(paused.nodeId).toBeUndefined();
  expect(paused.reason).toMatch(/paused/);
  expect(assembleState(inputs({ spawnsToday: 10 })).maps[0].next.reason).toMatch(/cap/);
  const none = assembleState(inputs({ maps: [{ ...walked, walk: "none" }] })).maps[0];
  expect(none.next.reason).toMatch(/walk: none/);
 });

 test("a served-only map shows its grillings and offers no autonomous work", () => {
  const served: ServeMap = { ...walked, key: `${REPO}#460`, root: 460, walk: "none", servedOnly: true };
  const map = assembleState(
   inputs({ maps: [served], reports: new Map([[served.key, report(FRONTIER)]]) }),
  ).maps[0];
  expect(map.grillings).toHaveLength(2);
  expect(map.autonomous).toHaveLength(0);
  expect(map.next.reason).toMatch(/not walked/);
 });

 test("execution approval is offered for typed task/build nodes, keeping interactive and untyped nodes gated", () => {
  const nodes = [entry("91", "task", "approve"), entry("92", "build", "approve"), entry("93", "prototype", "approve"), { ...entry("94", "build", "approve"), typed: false }];
  const state = assembleState(inputs({ reports: new Map([[walked.key, report(nodes)]]) }));
  expect(state.maps[0].decisions.map((d) => [d.id, d.approvable])).toEqual([["91", true], ["92", true], ["93", false], ["94", false]]);
  expect(state.maps[0].decisions[0].approvalVersion).toMatch(/^[a-f0-9]{64}$/);
 });

 test("dashboard offers bot propose approval, removes it when approved, and offers it after an edit", () => {
  const bot = (id: string, kind = "build"): FrontierEntry => ({ ...entry(id, kind), author: "bot", body: "Build this." });
  const pending = bot("95");
  const approved = { ...bot("96"), body: `Build this.\n<!-- ranger:approved by=alice at=2026-10-25T12:00:00Z version=${approvalVersion(bot("96").node, "Build this.")} -->` };
  const stale = { ...approved, ref: { id: "97" }, node: { ...approved.node, id: "97" }, body: approved.body.replace("Build this.", "Changed scope.") };
  const intake = { ...bot("98"), body: "Build this.\n<!-- ranger:intake discord=123 -->" };
  const principal = { ...bot("99"), author: "alice" };
  const skipped = { ...principal, ref: { id: "100" }, node: { ...principal.node, id: "100" } };
  const nodes = [pending, approved, stale, intake, principal, skipped, bot("101", "prototype"), { ...bot("102"), typed: false }, bot("103", "task")];
  const frontier = nodes.map((e) => classify(e, REPO, "full", registry, { botIdentity: "bot", principal: "alice", skip: ["100"] }));
  const reports = new Map<string, MapRead>([[walked.key, { ok: true, frontier, readAt: "2026-10-25T12:00:00Z", source: "ranger" }]]);
  const map = assembleState(inputs({ reports })).maps[0];
  expect(map.decisions.map((d) => [d.id, d.approvable])).toEqual([["95", true], ["97", true], ["100", false], ["101", false], ["102", false], ["103", true]]);
  expect(map.autonomous.map((n) => n.id)).toEqual(expect.arrayContaining(["96", "98", "99"]));
  expect(map.decisions.find((d) => d.id === "97")?.approvalVersion).not.toBe(approvalVersion(approved.node, approved.body));
  for (const override of [{ servedOnly: true }, { walk: "research-only" as const }]) {
   const restricted = assembleState(inputs({ maps: [{ ...walked, ...override }], reports })).maps[0];
   expect(restricted.decisions.some((d) => d.approvable)).toBe(false);
  }
 });

 test("the current job carries its title and map; a dead pid reads stale", () => {
  const live = assembleState(inputs({ workers: [worker({})] })).current;
  expect(live).toHaveLength(1);
  expect(live[0]).toMatchObject({ root: 1, nodeId: "50", title: "the running one", stale: false });
  const dead = assembleState(
   inputs({ workers: [worker({})], pidAlive: () => false }),
  ).current[0];
  expect(dead.stale).toBe(true);
  const done = assembleState(inputs({ workers: [worker({ status: "success" })] })).current;
  expect(done).toHaveLength(0);
  const merging = assembleState(
   inputs({ workers: [worker({ status: "awaiting-merge", pid: null })] }),
  ).current[0];
  expect(merging.stale).toBe(false);
 });

 test("a job in its review loop names the open session's substrate, not the builder's", () => {
  const session = (id: number, substrate: "claude" | "pi", kind: "review" | "fix-pass", endedAt: string | null) => ({
   id, substrate, kind, repo: REPO, nodeId: "50", generation: 1,
   startedAt: "2026-10-03T10:00:00Z", endedAt, outcome: endedAt === null ? null : ("ok" as const),
  });
  const built = worker({ substrate: "pi", phase: "review" });
  const at = (sessions: ReturnType<typeof session>[]) =>
   assembleState(inputs({ workers: [built], openSessions: sessions.filter((s) => s.endedAt === null) })).current[0];
  expect(at([session(1, "claude", "review", null)]).session).toEqual({ kind: "review", substrate: "claude" });
  expect(at([session(1, "claude", "review", "2026-10-03T10:01:00Z"), session(2, "pi", "fix-pass", null)]).session)
   .toEqual({ kind: "fix-pass", substrate: "pi" });
  expect(at([]).session).toBeNull();
  const other = { ...session(3, "claude", "review", null), nodeId: "51" };
  expect(assembleState(inputs({ workers: [built], openSessions: [other] })).current[0].session).toBeNull();
  const orphan = { ...session(4, "claude", "review", null), generation: 0 };
  expect(assembleState(inputs({ workers: [built], openSessions: [orphan] })).current[0].session).toBeNull();
 });

 test("ranger#357: a job past sage round 4 is flagged suspicious, round 4 is not", () => {
  const at = (reviewRound: number) => assembleState(inputs({ workers: [worker({ reviewRound })] })).current[0];
  expect(at(4).suspicious).toBe(false);
  expect(at(5).suspicious).toBe(true);
 });
});

describe("#37 — the session the dashboard may launch", () => {
 test("the child environment is an allowlist: no machine credential reaches it", () => {
  const env = childEnv({
   PATH: "/usr/bin",
   HOME: "/Users/someone",
   USER: "someone",
   GH_TOKEN: "ghp_machine",
   GH_CONFIG_DIR: "/Users/someone/.config/ranger/gh-config",
   RANGER_WRITE_GH_TOKEN_PERSONAL: "ghp_machine",
   RANGER_DISCORD_TOKEN: "discord",
   GITHUB_TOKEN: "ghp_other",
   ANTHROPIC_API_KEY: "sk",
  });
  expect(Object.keys(env).sort()).toEqual(["HOME", "PATH", "USER"]);
 });

 test("the prompt carries the repo and the id, and nothing from the tracker", () => {
  const plan = launchPlan({ repo: REPO, root: 1, nodeId: "12", cwd: "/Users/someone/acme" });
  expect(plan.prompt).toContain("#12");
  expect(plan.prompt).toContain(`--repo ${REPO}`);
  expect(plan.argv[0]).toBe(REX_BIN);
  expect(plan.argv.slice(1, 3)).toEqual(["new", "widgets-12"]);
  expect(plan.argv.at(-1)).toContain(plan.shellCommand);
  expect(plan.shellCommand).toContain("cd '/Users/someone/acme'");
 });

 test("a grilling prompt points filed build nodes at orienteer's build brief; an orienteer prompt does not repeat it", () => {
  const grill = launchPlan({ repo: REPO, root: 1, nodeId: "12", cwd: "/tmp" });
  expect(grill.prompt).toContain("grilling skill");
  expect(grill.prompt).toContain("`references/build-brief.md`");
  expect(grill.prompt).toContain("`## Deliverable`, `## Acceptance criteria`");
  const proto = launchPlan({ repo: REPO, root: 1, nodeId: "12", cwd: "/tmp", kind: "prototype" });
  expect(proto.prompt).toContain("orienteer skill");
  expect(proto.prompt).not.toContain("build-brief.md");
 });

 test("a checkout path with a quote is quoted, not executed", () => {
  const plan = launchPlan({ repo: REPO, root: 1, nodeId: "12", cwd: "/tmp/it's here" });
  expect(plan.shellCommand).toContain(`cd '/tmp/it'\\''s here'`);
 });
});

describe("#37 — the launch endpoint refuses", () => {
 const PORT = 7311;
 const TOKEN = "t".repeat(48);
 const setup = (
  over: {
   getState?: () => ReturnType<typeof assembleState>;
   verifyGrilling?: (map: unknown, nodeId: string, kind: string) => Promise<string | null>;
  } = {},
 ) => {
  const launched: string[][] = [];
  const handler = createHandler({
   port: PORT,
   token: TOKEN,
   getState: over.getState ?? (() => assembleState(inputs())),
   refresh: () => {},
   launch: (argv) => {
    launched.push(argv);
   },
   verifyGrilling: over.verifyGrilling ?? (async () => null),
   buildNow: { command: () => [], runVerb: async () => ({ code: 0, tail: "" }) },
  });
  return { handler, launched };
 };
 const post = (
  body: unknown,
  headers: Record<string, string> = {},
  path = "/api/grill",
 ) =>
  new Request(`http://127.0.0.1:${PORT}${path}`, {
   method: "POST",
   headers: {
    host: `127.0.0.1:${PORT}`,
    origin: `http://127.0.0.1:${PORT}`,
    "x-ranger-token": TOKEN,
    "content-type": "application/json",
    ...headers,
   },
   body: JSON.stringify(body),
  });
 const ok = { key: walked.key, id: "12" };

 test("a valid request launches once", async () => {
  const { handler, launched } = setup();
  const res = await handler(post(ok));
  expect(res.status).toBe(200);
  expect(launched).toHaveLength(1);
 });

 for (const substrate of ["claude", "codex", "pi"]) {
  test(`a grilling session launches the selected ${substrate} CLI`, async () => {
   const { handler, launched } = setup();
   const res = await handler(post({ ...ok, substrate, dryRun: true }));
   expect(res.status).toBe(200);
   expect(((await res.json()) as { shellCommand: string }).shellCommand).toContain(`&& ${substrate} '`);
   expect(launched).toHaveLength(0);
  });
 }

 test("a session refuses an arbitrary command as substrate", async () => {
  const { handler, launched } = setup();
  const res = await handler(post({ ...ok, substrate: "pi; touch /tmp/unwanted" }));
  expect(res.status).toBe(400);
  expect(launched).toHaveLength(0);
 });

 test("dry run returns the command and launches nothing", async () => {
  const { handler, launched } = setup();
  const res = await handler(post({ ...ok, dryRun: true }));
  expect(res.status).toBe(200);
  expect(((await res.json()) as { argv: string[] }).argv[0]).toBe(REX_BIN);
  expect(launched).toHaveLength(0);
 });

 const refusals: [string, Request][] = [
  ["no token", post(ok, { "x-ranger-token": "" })],
  ["wrong token", post(ok, { "x-ranger-token": "x".repeat(48) })],
  ["foreign origin", post(ok, { origin: "https://evil.example" })],
  ["rebound host", post(ok, { host: `evil.example:${PORT}` })],
  ["unknown map", post({ key: "other/repo#1", id: "12" })],
  ["non-numeric id", post({ key: walked.key, id: "12; rm -rf /" })],
  ["not a grilling on the frontier", post({ key: walked.key, id: "10" })],
 ];
 for (const [name, req] of refusals) {
  test(`refuses: ${name}`, async () => {
   const { handler, launched } = setup();
   const res = await handler(req);
   expect(res.status).toBeGreaterThanOrEqual(400);
   expect(launched).toHaveLength(0);
  });
 }

 test("a propose decision opens a session too, checked live as its own kind and worked with orienteer; an approve one does not", async () => {
  const frontier = [...FRONTIER, entry("21", "decision"), entry("22", "prototype"), entry("20", "task", "approve")];
  const seen: string[] = [];
  const { handler, launched } = setup({
   getState: () => assembleState(inputs({ reports: new Map([[walked.key, report(frontier)]]) })),
   verifyGrilling: async (_map, id, kind) => (seen.push(`${id}:${kind}`), null),
  });
  const map = assembleState(inputs({ reports: new Map([[walked.key, report(frontier)]]) })).maps[0];
  expect(map.decisions.map((d) => [d.id, d.launchable])).toEqual([["21", true], ["22", true], ["20", false]]);
  const dry = await handler(post({ key: walked.key, id: "22", dryRun: true }));
  expect(((await dry.json()) as { prompt: string }).prompt).toMatch(/a prototype waiting on me.*orienteer skill/);
  expect((await handler(post({ key: walked.key, id: "21" }))).status).toBe(200);
  expect(launched).toHaveLength(1);
  expect(seen).toEqual(["22:prototype", "21:decision"]);
  const approve = await handler(post({ key: walked.key, id: "20" }));
  expect(approve.status).toBe(409);
  expect(launched).toHaveLength(1);
 });

 test("refuses a map with no checkout", async () => {
  const { handler, launched } = setup({
   getState: () =>
    assembleState(inputs({ maps: [{ ...walked, localCheckout: undefined }] })),
  });
  const res = await handler(post(ok));
  expect(res.status).toBe(409);
  expect(launched).toHaveLength(0);
 });

 test("refuses a grilling the live read says is no longer open", async () => {
  const { handler, launched } = setup({ verifyGrilling: async () => "#12 is closed now" });
  const res = await handler(post(ok));
  expect(res.status).toBe(409);
  expect(((await res.json()) as { error: string }).error).toMatch(/closed/);
  expect(launched).toHaveLength(0);
 });

 test("the state endpoint refuses a rebound host too", async () => {
  const { handler } = setup();
  const res = await handler(
   new Request(`http://evil.example:${PORT}/api/state`, {
    headers: { host: `evil.example:${PORT}` },
   }),
  );
  expect(res.status).toBe(403);
 });

 test("the page refuses to be framed", async () => {
  const { handler } = setup();
  const res = await handler(
   new Request(`http://127.0.0.1:${PORT}/`, { headers: { host: `127.0.0.1:${PORT}` } }),
  );
  expect(res.status).toBe(200);
  expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
 });
});

describe("node #58 — the Build now endpoint", () => {
 const PORT = 7311;
 const TOKEN = "t".repeat(48);
 const setup = (getState: Parameters<typeof createHandler>[0]["getState"] = () => assembleState(inputs())) => {
  const built: { argv: string[]; env: Record<string, string> }[] = [];
  const launched: string[][] = [];
  const handler = createHandler({
   port: PORT,
   token: TOKEN,
   getState,
   refresh: () => {},
   launch: (argv) => {
    launched.push(argv);
   },
   verifyGrilling: async () => null,
   buildNow: {
    command: (map, nodeId) =>
     buildNowArgv({ bin: "/bin/ranger", key: map.key, nodeId, configPath: "/c/ranger.yaml" }),
    runVerb: async (argv, env) => {
     built.push({ argv, env });
     return { code: 1, tail: "ranger build-now: the headless implement lane is held by #663" };
    },
   },
  });
  return { handler, built, launched };
 };
 test("the dashboard HTTP reader projects a refusal from the coordinator ledger without launching", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dashboard-http-"));
  try {
   const path = join(dir, "fixture.yaml");
   const journalPath = join(dir, "state.sqlite");
   const workerBackend = { kind: "ssh", stateRoot: dir, configFile: join(dir, "backend.json") };
   writeFileSync(path, JSON.stringify({ maps: [{ repo: REPO, root: 1, nodes: ["7"], walk: "full", workerBackend }], state: { journalPath } }));
   const { config } = loadConfig(path, {});
   const maps = servedMaps(config);
   new Journal(journalPath).close();
   const reader = new ServeReader(config, maps, journalPath);
   const repository = "github:github.com/" + REPO;
   await recordPlacementRefusal(dir, {
    requestId: "example", repository, scopeId: workerScopeId(repository, 1, "7"), mode: "default",
    targets: [{ executorId: "fixture", decision: "refused", reason: "policy" }],
   });
   const { handler, launched, built } = setup(capture => stateFromJournal(config, maps, reader, new Date(), undefined, capture));
   const response = await handler(new Request("http://127.0.0.1:7311/api/state"));
   expect(response.status).toBe(200);
   expect(await response.json()).toMatchObject({
    liveWorkVersion: 1, current: [],
    placement: { version: 1, observations: [{ state: "refused", targets: [{ reason: "policy" }] }] },
   });
   expect(launched).toEqual([]);
   expect(built).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
 });
 const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://127.0.0.1:${PORT}/api/build-now`, {
   method: "POST",
   headers: {
    host: `127.0.0.1:${PORT}`,
    origin: `http://127.0.0.1:${PORT}`,
    "x-ranger-token": TOKEN,
    "content-type": "application/json",
    ...headers,
   },
   body: JSON.stringify(body),
  });
 const ok = { key: walked.key, id: "10" };

 test("a walkable node runs build-now --force once and returns its exit code and output tail", async () => {
  const { handler, built, launched } = setup();
  const res = await handler(post(ok));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({
   nodeId: "10",
   exitCode: 1,
   tail: "ranger build-now: the headless implement lane is held by #663",
  });
  expect(built).toHaveLength(1);
  expect(built[0].argv).toEqual([
   "/bin/ranger", "build-now", "10", "--map", `${REPO}#1`, "--force", "--config", "/c/ranger.yaml",
  ]);
  expect(launched).toHaveLength(0);
 });

 test("the verb runs with the launcher's allowlisted environment", async () => {
  const { handler, built } = setup();
  await handler(post(ok));
  expect(built[0].env).toEqual(childEnv(process.env));
 });

 test("the next node in queue is buildable too: it is one of the walkable nodes", async () => {
  const state = assembleState(inputs());
  const next = state.maps[0].next.nodeId!;
  expect(state.maps[0].autonomous.map((n) => n.id)).toContain(next);
  const { handler, built } = setup(() => state);
  expect((await handler(post({ key: walked.key, id: next }))).status).toBe(200);
  expect(built).toHaveLength(1);
 });

 test("dry run returns the argv and runs nothing", async () => {
  const { handler, built } = setup();
  const res = await handler(post({ ...ok, dryRun: true }));
  expect(((await res.json()) as { argv: string[] }).argv).toContain("--force");
  expect(built).toHaveLength(0);
 });

 const refusals: [string, Request][] = [
  ["no token", post(ok, { "x-ranger-token": "" })],
  ["wrong token", post(ok, { "x-ranger-token": "x".repeat(48) })],
  ["foreign origin", post(ok, { origin: "https://evil.example" })],
  ["rebound host", post(ok, { host: `evil.example:${PORT}` })],
  ["unknown map", post({ key: "other/repo#1", id: "10" })],
  ["non-numeric id", post({ key: walked.key, id: "10 --map x" })],
  ["a grilling (not walkable)", post({ key: walked.key, id: "12" })],
  ["a skip-listed node", post({ key: walked.key, id: "11" })],
  ["an id not on the frontier", post({ key: walked.key, id: "99" })],
 ];
 for (const [name, req] of refusals) {
  test(`refuses: ${name}`, async () => {
   const { handler, built } = setup();
   const res = await handler(req);
   expect(res.status).toBeGreaterThanOrEqual(400);
   expect(built).toHaveLength(0);
  });
 }

 test("refuses a serve-only map: ranger does not walk it", async () => {
  const served: ServeMap = { ...walked, key: `${REPO}#460`, root: 460, walk: "none", servedOnly: true };
  const { handler, built } = setup(() =>
   assembleState(inputs({ maps: [served], reports: new Map([[served.key, report(FRONTIER)]]) })),
  );
  expect((await handler(post({ key: served.key, id: "10" }))).status).toBe(404);
  expect(built).toHaveLength(0);
 });

 test("the argv refuses a bad id or map", () => {
  expect(() => buildNowArgv({ bin: "b", key: `${REPO}#1`, nodeId: "1;x", configPath: "c" })).toThrow();
  expect(() => buildNowArgv({ bin: "b", key: "bad repo#1", nodeId: "1", configPath: "c" })).toThrow();
 });

 test("runVerb returns the exit code and the last lines of output", async () => {
  const run = await runVerb(
   ["/bin/sh", "-c", "for i in $(seq 1 30); do echo line$i; done; echo oops >&2; exit 3"],
   childEnv(process.env),
  );
  expect(run.code).toBe(3);
  const lines = run.tail.split("\n");
  expect(lines).toHaveLength(20);
  expect(lines.at(-1)).toBe("oops");
  expect((await runVerb(["/nonexistent/ranger"], {})).code).toBe(-1);
 });

 test("runVerb stops waiting past its wait but never kills the verb", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-runverb-"));
  const done = join(dir, "done");
  try {
   const run = await runVerb(
    ["/bin/sh", "-c", `echo claiming; sleep 0.6; echo finished > ${done}`],
    childEnv(process.env),
    150,
   );
   expect(run.code).toBeNull();
   expect(run.tail).toMatch(/^claiming\n\(still running after 0 s, pid \d+; not killed/);
   expect(existsSync(done)).toBe(false);
   await Bun.sleep(1000);
   // The verb ran to its end after the answer: a kill could have cut a claim short.
   expect(readFileSync(done, "utf8")).toBe("finished\n");
  } finally {
   rmSync(dir, { recursive: true, force: true });
  }
 });

 describe("the page's Build now button", () => {
  const url = `http://127.0.0.1:${PORT}/`;
  const oneNode = (over: Partial<StateInputs> = {}) =>
   assembleState(inputs({ reports: new Map([[walked.key, report([entry("10", "task")])]]), ...over }));
  const question = "Build #10 — node 10 now?\n\nClaims it under the machine account and starts its worker (ranger build-now --force).";

  for (const section of ["next", "auto"]) {
   test(`in #${section}, confirmed, sends the node once and shows the verb's failure and output`, async () => {
    const { handler, built } = setup(() => oneNode());
    const page = await openDashboardPage({ url, fetch: handler, confirm: () => true });
    await page.click("Build now", section);
    expect(page.confirms).toEqual([question]);
    expect(page.actions).toEqual([{ method: "POST", path: "/api/build-now", token: TOKEN, body: { key: walked.key, id: "10" } }]);
    expect(built).toHaveLength(1);
    expect(page.text("msg")).toBe("build-now #10 exited 1 — refused or failed.");
    expect(page.text("out")).toBe("ranger build-now: the headless implement lane is held by #663");
   });
  }

  test("its confirm names the lane holder it builds beside, and declined it sends nothing", async () => {
   const { handler, built } = setup(() => oneNode({ laneHolders: { visual: null, headless: worker({ nodeId: "663" }) } }));
   const page = await openDashboardPage({ url, fetch: handler, confirm: () => false });
   await page.click("Build now", "next");
   expect(page.confirms).toEqual([`${question}\n\nBuilds beside #663 (${REPO}#1, running), which holds the headless lane.`]);
   expect(page.actions).toEqual([]);
   expect(built).toEqual([]);
  });

  test("a build the server refuses shows the server's reason", async () => {
   let state = oneNode();
   const { handler, built } = setup(() => state);
   const page = await openDashboardPage({ url, fetch: handler, confirm: () => true });
   state = oneNode({ reports: new Map([[walked.key, report([])]]) });
   await page.click("Build now", "next");
   expect(page.text("msg")).toBe(`Could not build #10: #10 is not walkable on ${walked.key}'s frontier`);
   expect(built).toEqual([]);
  });

  test("a request that never reaches the server shows why, for an action and for the 15 s state read", async () => {
   const { handler } = setup(() => oneNode());
   let down = "";
   const page = await openDashboardPage({
    url, confirm: () => true,
    fetch: (request) => {
     if (new URL(request.url).pathname === down) throw new Error("connection refused");
     return handler(request);
    },
   });
   down = "/api/build-now";
   await page.click("Build now", "next");
   expect(page.text("msg")).toBe("Could not build #10: connection refused");
   down = "/api/state";
   await page.advance(15_000);
   expect(page.text("msg")).toBe("Could not read state: connection refused");
  });
 });
});

describe("serve refuses to start without every served repo's read-only token (2026-10-05)", () => {
 const config = {
  maps: [
   { repo: "the-metafactory/ranger", root: 1 },
   { repo: "jcfischer/seelite", root: 1 },
   { repo: "jcfischer/seelite", root: 460 },
  ],
  auth: { readOnlyTokens: { "the-metafactory/*": "RO_METAFACTORY", "jcfischer/*": "RO_PERSONAL" }, writeTokens: {} },
 } as unknown as RangerConfig;

 test("a missing token is named, with the way to start it that sets them", () => {
  expect(() => assertReadOnlyTokens(config, config.maps, { RO_METAFACTORY: "ro1" })).toThrow(
   /read-only token env RO_PERSONAL is unset[\s\S]*Start the dashboard through ~\/bin\/ranger serve/,
  );
  // each repo once, however many of its maps are served
  try {
   assertReadOnlyTokens(config, config.maps, {});
  } catch (error) {
   expect(String(error).match(/is unset/g)).toHaveLength(2);
  }
 });

 test("with every token set it passes", () => {
  expect(() => assertReadOnlyTokens(config, config.maps, { RO_METAFACTORY: "ro1", RO_PERSONAL: "ro2" })).not.toThrow();
 });
});

describe("#37 — a checkout the session may open", () => {
 const config = (localCheckout: string, canonical?: string) =>
  ({
   version: 1,
   maps: [{ repo: REPO, root: 1, walk: "full", localCheckout, canonical, skip: [], commands: {}, autoMerge: false, base: "main" }],
   auth: { readOnlyTokens: {}, writeTokens: {} },
   bot: {},
   principal: {},
   state: { journalPath: "/tmp/x.sqlite", canonicalRoot: "/srv/ranger-repos" },
   workers: { spawnCapPerDay: 10, wallClockMin: 90, maxAttempts: 2, deadmanThreshold: 3, reviewRounds: 2 },
  }) as unknown as RangerConfig;

 test("the dashboard neither exposes a planning pin nor predicts an unverified claim", () => {
  const cfg = config("/checkout");
  cfg.maps[0].planning = { file: "/private/inputs", sha256: "a".repeat(64) };
  const maps = servedMaps(cfg);
  expect(JSON.stringify(maps)).not.toContain("/private/inputs");
  expect(JSON.stringify(maps)).not.toContain("a".repeat(64));
  const next = assembleState(inputs({ maps })).maps[0].next;
  expect(next.nodeId).toBeUndefined();
  expect(next.reason).toContain("private planning");
 });

 test("the principal's own checkout is offered", () => {
  expect(servedMaps(config("/Users/someone/acme"))[0].localCheckout).toBe("/Users/someone/acme");
 });

 test("a path inside the machine account's clones is refused, and says why", () => {
  for (const path of ["/srv/ranger-repos/acme/widgets", "/srv/ranger-repos", "/srv/ranger-repos/x/.worktrees/node-1"]) {
   const map = servedMaps(config(path))[0];
   expect(map.localCheckout).toBeUndefined();
   expect(map.checkoutRefused).toMatch(/machine-account clone/);
  }
  expect(servedMaps(config("/opt/clone", "/opt/clone"))[0].localCheckout).toBeUndefined();
 });
});

describe("#37 — a registered map is shown from ranger's own cache, with no GitHub call", () => {
 const cfg = (journalPath: string) =>
  ({
   version: 1,
   maps: [{ repo: REPO, root: 1, walk: "full", skip: ["11"], commands: {}, autoMerge: false, base: "main" }],
   auth: { readOnlyTokens: {}, writeTokens: {} },
   bot: { identity: "bot" },
   principal: {},
   state: { journalPath, canonicalRoot: "/srv/ranger-repos" },
   workers: { spawnCapPerDay: 10, wallClockMin: 90, maxAttempts: 2, deadmanThreshold: 3, reviewRounds: 2 },
   budget: { graphqlFloor: 1000, rateLimitCooldownMin: 10, frontierMaxAgeMin: 60 },
   substrates: { fiveHourMaxUsedPct: 70, sevenDayMaxUsedPct: 80, claudeProbeMaxAgeMin: 15, codexReadMaxAgeMin: 5 },
  }) as unknown as RangerConfig;

 test("the cached frontier is classified as the walk classifies it, and stamped with its age", () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-serve-cache-"));
  const path = join(dir, "state.sqlite");
  const writer = new Journal(path);
  writer.setHealth(
   `frontier:${REPO}#1`,
   JSON.stringify({
    sentinel: "s",
    fetchedAt: "2026-10-03T09:00:00Z",
    frontier: { repo: REPO, root: "1", frontier: FRONTIER },
   }),
  );
  writer.close();
  const config = cfg(path);
  const maps = servedMaps(config);
  const reader = new ServeReader(config, maps, path);
  const map = stateFromJournal(config, maps, reader).maps[0];
  expect(map).toMatchObject({ ok: true, readAt: "2026-10-03T09:00:00Z", source: "ranger" });
  expect(map.autonomous.map((n) => n.id)).toEqual(["10", "14"]);
  expect(map.grillings.map((g) => g.id)).toEqual(["12", "13"]);
  expect(reader.refreshing).toBe(false);
  rmSync(dir, { recursive: true });
 });

 test("no cache yet says so, rather than reading GitHub", () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-serve-cache-"));
  const path = join(dir, "state.sqlite");
  new Journal(path).close();
  const config = cfg(path);
  const maps = servedMaps(config);
  const map = stateFromJournal(config, maps, new ServeReader(config, maps, path)).maps[0];
  expect(map.ok).toBe(false);
  expect(map.error).toMatch(/next tick/);
  rmSync(dir, { recursive: true });
 });

 test("title refresh discards malformed keys and continues with valid titles", async () => {
  const reads: string[] = [];
  const reader = new ServeReader(cfg("/nonexistent"), [], "/nonexistent", {
   issue: async (repo, id) => {
    reads.push(`${repo}#${id}`);
    return { title: `title ${id}`, labels: [] };
   },
   pr: async () => null,
  });
  const refresh = async () => {
   reader.refresh();
   for (let i = 0; i < 100 && reader.refreshing; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
   }
   expect(reader.refreshing).toBe(false);
   expect(reader.lastError).toBeNull();
  };
  const malformed = encodeForgeRef(parseForgeRef(REPO), "<@123>").key;
  reader.want([malformed, "not-a-repo#12", `${REPO}#50`]);
  await refresh();
  expect(reader.titles.get(`${REPO}#50`)).toBe("title 50");
  expect(reader.titles.has(malformed)).toBe(false);
  expect(reads).toEqual([`${REPO}#50`]);

  // A second refresh must not encounter the discarded keys again.
  reader.want([`${REPO}#51`]);
  await refresh();
  expect(reader.titles.get(`${REPO}#51`)).toBe("title 51");
  expect(reads).toEqual([`${REPO}#50`, `${REPO}#51`]);
 });
});

describe("#37 — the journal is read, never written", () => {
 test("no journal file: nothing is created", () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-serve-"));
  const path = join(dir, "state.sqlite");
  expect(Journal.openReadOnly(path)).toBeNull();
  expect(existsSync(path)).toBe(false);
  rmSync(dir, { recursive: true });
 });

 test("the veto set is one read", () => {
  const j = new Journal(":memory:");
  j.recordVeto({ repo: "acme/widgets", nodeId: "10", commentId: "c1" });
  j.recordVeto({ repo: "acme/gadgets", nodeId: "14", commentId: "c2" });
  expect(j.listVetoes().map((v) => `${v.repo}#${v.nodeId}`).sort()).toEqual(["acme/gadgets#14", "acme/widgets#10"]);
  j.close();
 });

 test("an existing journal reads, and a write is refused without touching it", () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-serve-"));
  const path = join(dir, "state.sqlite");
  const writer = new Journal(path);
  writer.upsertWorker({ root: 1, nodeId: "50", repo: REPO, status: "running", attempts: 0 });
  writer.close();
  const before = statSync(path).mtimeMs;
  const reader = Journal.openReadOnly(path);
  expect(reader?.listWorkers()).toHaveLength(1);
  expect(() => reader?.setPaused(true)).toThrow();
  reader?.close();
  expect(statSync(path).mtimeMs).toBe(before);
  rmSync(dir, { recursive: true });
 });
});

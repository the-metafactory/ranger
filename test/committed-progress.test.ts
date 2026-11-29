import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCmd } from "../src/exec.ts";
import { FencedError, Journal } from "../src/journal.ts";
import { resumeNode } from "../src/resume.ts";
import { runNode } from "../src/worker.ts";
import { checkpointNode, confirmPreservedProgress, nodeCheckpoint, preserveNodeProgress, preserveUnmergedClosure, progressRemote, reconcileNodeProgress } from "../src/node-progress.ts";
import type { OperatorPushRange } from "../src/forge.ts";
import { runMergeDesk } from "../src/merge-desk.ts";
import { processResumeQueue } from "../src/resume.ts";
import type { ImplementContext } from "../src/implement.ts";
import { implementWorker, restoreEnv, rig, type Rig } from "./implement-rig.ts";
import { gitIn } from "./support.ts";
import { eligibleCodexReading } from "./fixtures/substrate-readings.ts";

const rigs: Rig[] = [];
afterEach(() => { for (const r of rigs.splice(0)) { r.journal.close(); rmSync(r.dir, { recursive: true, force: true }); } restoreEnv(); });
async function fixture() {
 const r = await rig({ test: "test ! -f src/feature.ts" });
 rigs.push(r);
 return r;
}
const git = (cwd: string, args: string[]): Promise<string> => gitIn(cwd)(args);
function context(r: Rig): ImplementContext {
 const row = r.journal.getWorker("20", "acme/widgets");
 if (row?.worktree == null) throw new Error("missing worktree");
 return { ...r.ctx, canonical: r.ctx.map.canonical!, worktree: row.worktree,
  node: JSON.parse(readFileSync(join(r.dir, "data/acme__widgets-node-20.json"), "utf8")),
  rootNode: JSON.parse(readFileSync(join(r.dir, "data/acme__widgets-node-1.json"), "utf8")),
  readOnlyToken: "ghp_read", generation: row.generation, branch: "node/20-add-the-feature-module", ratify: "auto",
  workerRun: async () => ({ code: 0, stdout: "", stderr: "" }), sessionJournal: join(r.dir, "session.sqlite") };
}

test("failed supervisor tests preserve exact committed work without PR or passing evidence", async () => {
 const r = await fixture();
 expect((await runNode("20", r.ctx)).status).toBe("failed");
 const ctx = context(r);
 const checkpoint = nodeCheckpoint(ctx);
 const sha = await git(ctx.worktree, ["rev-parse", "HEAD"]);
 expect(checkpoint).toMatchObject({ repo: "acme/widgets", nodeId: "20", branch: ctx.branch, sha, preservedSha: sha, phase: "implement" });
 expect(checkpoint?.evidence).toEqual([{ sha, kind: "tests", result: "failed", detail: "supervisor local tests exited 1" }]);
 expect(await r.github.sha(ctx.branch)).toBe(sha);
 expect(r.github.prs.size).toBe(0);
 expect(r.journal.listNodeEvents("acme/widgets", "20").some(event => event.kind === "progress-preserved" && event.detail?.includes(sha))).toBe(true);
});

test("a fresh clone and journal recover the exact failed-test commit and run the outstanding gate", async () => {
 const r = await fixture();
 expect((await runNode("20", r.ctx)).status).toBe("failed");
 const original = context(r);
 const sha = await git(original.worktree, ["rev-parse", "HEAD"]);
 r.journal.close();
 renameSync(r.canonical, `${r.canonical}-unavailable`);
 const fresh = join(r.dir, "fresh-canonical");
 await git(r.dir, ["clone", r.origin, fresh]);
 const journal = new Journal(join(r.dir, "fresh.sqlite"));
 r.journal = journal;
 r.ctx.journal = journal;
 r.ctx.map.canonical = fresh;
 r.ctx.workerCommand = [implementWorker, "noop"];
 let gateRuns = 0;
 r.ctx.map.commands.test = "test -f src/feature.ts";
 r.ctx.shellRun = async (command, options) => {
  if (command === "test -f src/feature.ts") gateRuns++;
  return runCmd("/bin/sh", ["-c", command], options);
 };
 journal.upsertWorker({ nodeId: "20", repo: "acme/widgets", root: 1, status: "claimed", lane: "implement" });
 expect(journal.nodeProgress("acme/widgets", "20")).toBeNull();
 const resumed = await runNode("20", r.ctx);
 expect(resumed.status).toBe("awaiting-merge");
 expect(gateRuns).toBeGreaterThan(0);
 const recovered = context(r);
 expect(await git(recovered.worktree, ["rev-parse", "HEAD"])).toBe(sha);
 expect(nodeCheckpoint(recovered)).toMatchObject({ sha, preservedSha: sha });
 expect(nodeCheckpoint(recovered)?.evidence.every(evidence => evidence.sha === sha)).toBe(true);
});

test("push rejection parks with explicit durability failure and local recovery", async () => {
 const r = await fixture();
 r.ctx.shellRun = async (command, options) => {
  if (command === "test ! -f src/feature.ts") renameSync(r.origin, `${r.origin}-unavailable`);
  return { code: 1, stdout: "", stderr: "required test failed" };
 };
 const outcome = await runNode("20", r.ctx);
 expect(outcome.status).toBe("parked");
 expect(outcome.detail).toContain("durability failure");
 expect(outcome.detail).toContain("not confirmed recoverable on another machine");
 expect(outcome.detail).toContain("local recovery:");
 const checkpoint = nodeCheckpoint(context(r));
 expect(checkpoint?.preservedSha).toBeNull();
 expect(checkpoint?.durabilityError).toContain("durability failure");
 expect(r.github.prs.size).toBe(0);
});

test("checkpoint and preservation repeat without regressing evidence, phase or SHA", async () => {
 const r = await fixture();
 await runNode("20", r.ctx);
 const ctx = context(r);
 await checkpointNode(ctx, { evidence: { sha: await git(ctx.worktree, ["rev-parse", "HEAD"]), kind: "tests", result: "passed", detail: "checked" } });
 r.journal.updateWorker("20", "acme/widgets", { phase: "review" });
 await checkpointNode(ctx);
 const before = nodeCheckpoint(ctx);
 expect(await preserveNodeProgress(ctx)).toBeNull();
 r.journal.updateWorker("20", "acme/widgets", { phase: "implement" });
 expect(await preserveNodeProgress(ctx)).toBeNull();
 expect(nodeCheckpoint(ctx)).toEqual(before);
 const base = await git(ctx.worktree, ["rev-parse", "origin/main"]);
 await expect(checkpointNode(ctx, { sha: base })).rejects.toThrow("saved progress was retained");
 expect(nodeCheckpoint(ctx)).toEqual(before);
});

test("new committed SHA drops old evidence and stale generation cannot change checkpoint", async () => {
 const r = await fixture();
 await runNode("20", r.ctx);
 const ctx = context(r);
 const before = nodeCheckpoint(ctx)!;
 writeFileSync(join(ctx.worktree, "another.txt"), "new progress");
 await git(ctx.worktree, ["add", "another.txt"]);
 await git(ctx.worktree, ["commit", "-m", "new progress"]);
 const next = await checkpointNode(ctx);
 expect(next.sha).not.toBe(before.sha);
 expect(next.evidence).toEqual([]);
 await expect(checkpointNode(ctx, { evidence: before.evidence[0] })).rejects.toThrow("cannot certify checkpoint");
 r.journal.beginGeneration("20", "acme/widgets");
 await expect(checkpointNode(ctx)).rejects.toThrow("superseded");
 expect(nodeCheckpoint(ctx)).toEqual(next);
});

test("divergent checkpoint and worktree retain both sides and refuse reconciliation", async () => {
 const r = await fixture();
 await runNode("20", r.ctx);
 const ctx = context(r);
 const saved = nodeCheckpoint(ctx)!;
 await git(ctx.worktree, ["reset", "--hard", "origin/main"]);
 writeFileSync(join(ctx.worktree, "other.txt"), "other work");
 await git(ctx.worktree, ["add", "other.txt"]);
 await git(ctx.worktree, ["commit", "-m", "divergent work"]);
 const other = await git(ctx.worktree, ["rev-parse", "HEAD"]);
 await expect(reconcileNodeProgress(ctx, saved.sha)).rejects.toThrow("diverges from checkpoint");
 expect(await git(ctx.worktree, ["rev-parse", "HEAD"])).toBe(other);
 expect(nodeCheckpoint(ctx)).toEqual(saved);
});

test("restart reconciles a push that completed before checkpoint persistence", async () => {
 const r = await fixture();
 await runNode("20", r.ctx);
 let ctx = context(r);
 writeFileSync(join(ctx.worktree, "recovered.txt"), "committed before crash");
 await git(ctx.worktree, ["add", "recovered.txt"]);
 await git(ctx.worktree, ["commit", "-m", "progress before crash"]);
 const sha = await git(ctx.worktree, ["rev-parse", "HEAD"]);
 const save = r.journal.saveNodeProgress.bind(r.journal);
 const interrupted = spyOn(r.journal, "saveNodeProgress").mockImplementation((repo, node, generation, expected, value) => {
  if (JSON.parse(value).preservedSha === sha) throw new FencedError("simulated process crash after push");
  return save(repo, node, generation, expected, value);
 });
 await expect(preserveNodeProgress(ctx)).rejects.toThrow("simulated process crash");
 interrupted.mockRestore();
 expect(await r.github.sha(ctx.branch)).toBe(sha);
 expect(nodeCheckpoint(ctx)?.preservedSha).not.toBe(sha);
 const path = r.journal.path;
 r.journal.close();
 r.journal = new Journal(path);
 r.ctx.journal = r.journal;
 r.journal.beginGeneration("20", "acme/widgets");
 ctx = context(r);
 await reconcileNodeProgress(ctx, await progressRemote(ctx));
 expect(nodeCheckpoint(ctx)).toMatchObject({ sha, preservedSha: sha, phase: "implement", evidence: [] });
});

test("resume tests and publishes a local descendant before reviewing the stale PR head", async () => {
 const r = await rig({}); rigs.push(r);
 expect((await runNode("20", r.ctx)).status).toBe("awaiting-merge");
 const before = context(r);
 const old = nodeCheckpoint(before)!.sha;
 writeFileSync(join(before.worktree, "finish.txt"), "finish fix");
 await git(before.worktree, ["add", "finish.txt"]);
 await git(before.worktree, ["commit", "-m", "finish fix before park"]);
 const sha = await git(before.worktree, ["rev-parse", "HEAD"]);
 r.journal.updateWorker("20", "acme/widgets", { status: "parked", pid: null, phase: "review" });
 r.ctx.workerCommand = [implementWorker, "noop"];
 const reviewed: string[] = [];
 r.ctx.reviewer = async (_repo, pr) => {
  const live = await r.github.getPr("acme/widgets", pr);
  reviewed.push(live.headSha);
  return { verdict: "approved", commitId: live.headSha, blockers: 0, majors: 0, nits: 0, body: "Approved", summary: "Approved" };
 };
 expect((await runNode("20", r.ctx)).status).toBe("awaiting-merge");
 expect(await r.github.sha(before.branch)).toBe(sha);
 expect(reviewed).toEqual([sha]);
 expect(r.journal.listNodeEvents("acme/widgets", "20").some(event => event.kind === "pushed" && event.detail?.includes(old) && event.detail.includes(sha))).toBe(true);
 expect(nodeCheckpoint(context(r))?.evidence.every(evidence => evidence.sha === sha)).toBe(true);
});

async function squashMerge(r: Rig, branch: string): Promise<string> {
 const dir = mkdtempSync(join(tmpdir(), "ranger-squash-"));
 const git = gitIn(dir);
 try {
  await git(["clone", "--branch", "main", r.origin, "."]);
  await git(["fetch", "origin", `refs/heads/${branch}`]);
  await git(["merge", "--squash", "FETCH_HEAD"]);
  await git(["commit", "-m", `squash ${branch}`]);
  const squash = await git(["rev-parse", "HEAD"]);
  await git(["push", "origin", "HEAD:refs/heads/main"]);
  await runCmd("git", ["update-ref", "-d", `refs/heads/${branch}`], { cwd: r.origin });
  return squash;
 } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function markSquashMerged(r: Rig, squash: string): Promise<void> {
 const stored = r.github.prs.get(1);
 if (stored === undefined) throw new Error("missing PR #1");
 stored.merged = true;
 stored.state = "closed";
 stored.mergedSha = squash;
 stored.mergedBy = "jcfischer";
}

test("a squash-merged PR that already holds every worktree change closes without a push", async () => {
 const r = await rig({}); rigs.push(r);
 expect((await runNode("20", r.ctx)).status).toBe("awaiting-merge");
 const ctx = context(r);
 const here = await git(ctx.worktree, ["rev-parse", "HEAD"]);
 const squash = await squashMerge(r, ctx.branch);
 expect(squash).not.toBe(here);
 await markSquashMerged(r, squash);
 const pr = await r.github.getPr("acme/widgets", 1);
 expect(pr.mergeCommitSha).toBe(squash);
 await preserveUnmergedClosure(ctx, pr);
 expect(await r.github.sha(ctx.branch)).toBe("");
 expect(await git(ctx.worktree, ["rev-parse", "HEAD"])).toBe(here);
 expect(r.journal.listNodeEvents("acme/widgets", "20").some(event => event.kind === "progress-preserved")).toBe(false);
});

test("a squash-merged PR whose head builds on the worktree head closes, even when later commits rewrote its lines", async () => {
 const r = await rig({}); rigs.push(r);
 expect((await runNode("20", r.ctx)).status).toBe("awaiting-merge");
 const ctx = context(r);
 const here = await git(ctx.worktree, ["rev-parse", "HEAD"]);
 const operator = mkdtempSync(join(tmpdir(), "ranger-operator-"));
 let prHead: string;
 try {
  const op = gitIn(operator);
  await op(["clone", "--branch", ctx.branch, r.origin, "."]);
  writeFileSync(join(operator, "src/feature.ts"), "export const feature = \"rewritten by the operator\";\n");
  await op(["commit", "-qam", "operator rework on top of the worker's commit"]);
  await op(["push", "origin", `HEAD:refs/heads/${ctx.branch}`, "HEAD:refs/pull/1/head"]);
  prHead = await op(["rev-parse", "HEAD"]);
 } finally { rmSync(operator, { recursive: true, force: true }); }
 const squash = await squashMerge(r, ctx.branch);
 await markSquashMerged(r, squash);
 const pr = { ...await r.github.getPr("acme/widgets", 1), headSha: prHead };
 expect((await runCmd("git", ["cat-file", "-e", `${prHead}^{commit}`], { cwd: ctx.worktree })).code).not.toBe(0);
 await preserveUnmergedClosure(ctx, pr);
 expect(await git(ctx.worktree, ["rev-parse", "HEAD"])).toBe(here);
 expect(r.journal.listNodeEvents("acme/widgets", "20").some(event => event.kind === "progress-preserved")).toBe(false);
});

test("a squash-merged PR that lacks a worktree change still parks on the preserved progress", async () => {
 const r = await rig({}); rigs.push(r);
 expect((await runNode("20", r.ctx)).status).toBe("awaiting-merge");
 const ctx = context(r);
 const squash = await squashMerge(r, ctx.branch);
 await markSquashMerged(r, squash);
 writeFileSync(join(ctx.worktree, "not-merged.txt"), "work the merged PR lacks\n");
 await git(ctx.worktree, ["add", "not-merged.txt"]);
 await git(ctx.worktree, ["commit", "-m", "work after the squash merge"]);
 const here = await git(ctx.worktree, ["rev-parse", "HEAD"]);
 const pr = await r.github.getPr("acme/widgets", 1);
 await expect(preserveUnmergedClosure(ctx, pr)).rejects.toThrow("additional committed progress");
 expect(await r.github.sha(ctx.branch)).toBe(here);
 expect(await git(ctx.worktree, ["rev-parse", "HEAD"])).toBe(here);
});

for (const graphClosed of [false, true]) test(`a merged PR preserves newer local progress before closure cleanup (graph closed: ${graphClosed})`, async () => {
 const r = await rig({}); rigs.push(r);
 expect((await runNode("20", r.ctx)).status).toBe("awaiting-merge");
 const ctx = context(r);
 const old = nodeCheckpoint(ctx)!.sha;
 await r.github.merge(1);
 await git(r.origin, ["update-ref", "-d", `refs/heads/${ctx.branch}`]);
 writeFileSync(join(ctx.worktree, "not-merged.txt"), "new work after merged head");
 await git(ctx.worktree, ["add", "not-merged.txt"]);
 await git(ctx.worktree, ["commit", "-m", "new committed progress"]);
 const sha = await git(ctx.worktree, ["rev-parse", "HEAD"]);
 if (graphClosed) {
  const path = join(r.dir, "data/acme__widgets-node-20.json");
  const node = JSON.parse(readFileSync(path, "utf8"));
  node.status = "closed";
  writeFileSync(path, JSON.stringify(node));
 }
 r.journal.updateWorker("20", "acme/widgets", { status: "parked", pid: null });
 const outcome = await runNode("20", r.ctx);
 expect(outcome.status).toBe("parked");
 expect(outcome.detail).toContain("additional committed progress");
 expect(outcome.detail).toContain(old);
 expect(outcome.detail).toContain(sha);
 expect(await r.github.sha(ctx.branch)).toBe(sha);
 expect(await git(ctx.worktree, ["rev-parse", "HEAD"])).toBe(sha);
 expect(nodeCheckpoint(context(r))?.preservedSha).toBe(sha);
});

for (const remoteFails of [false, true]) test(`committed substrate-cap progress survives handoff (remote fails: ${remoteFails})`, async () => {
 const r = await rig({}); rigs.push(r);
 r.ctx.substrate = "claude";
 delete r.ctx.workerCommand;
 r.ctx.substrateReaders = { claude: async () => { throw new Error("unavailable"); }, codex: eligibleCodexReading };
 let calls = 0;
 let committed = "";
 r.ctx.worker = async (prompt, options) => {
  calls++;
  if (calls !== 1) throw new Error("preserved commit must be adopted without another coding session");
  const built = await runCmd(implementWorker, ["build", prompt], options);
  expect(built.code).toBe(0);
  committed = await git(options.cwd!, ["rev-parse", "HEAD"]);
  if (remoteFails) renameSync(r.origin, `${r.origin}-unavailable`);
  return { code: 1, stdout: `{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":${Math.floor(Date.now() / 1000) + 3600}}}\n`, stderr: "" };
 };
 const outcome = await runNode("20", r.ctx);
 expect(calls).toBe(1);
 expect(await git(context(r).worktree, ["rev-parse", "HEAD"])).toBe(committed);
 if (remoteFails) {
  expect(outcome.status).toBe("parked");
  expect(outcome.detail).toContain("durability failure");
  expect(r.journal.listNodeEvents("acme/widgets", "20").some(event => event.kind === "substrate-capped")).toBe(false);
 } else {
  expect(outcome.status).toBe("awaiting-merge");
  expect(await r.github.sha(context(r).branch)).toBe(committed);
  expect(r.journal.deadmanCount()).toBe(0);
 }
});

test("a green command that edits source records no passing SHA gate", async () => {
 const r = await rig({ test: "echo changed >> README.md" }); rigs.push(r);
 const outcome = await runNode("20", r.ctx);
 expect(outcome.status).toBe("failed");
 expect(outcome.detail).toContain("no exact-SHA test evidence was accepted");
 const checkpoint = nodeCheckpoint(context(r));
 expect(checkpoint?.evidence.some(evidence => evidence.kind === "tests" && evidence.result === "passed")).toBe(false);
 expect(checkpoint?.evidence.some(evidence => evidence.kind === "tests-gate" && evidence.result === "passed")).toBe(false);
 expect(r.github.prs.size).toBe(0);
});

test("a valid timeout retry replaces unknown evidence with an accepted exact-SHA gate", async () => {
 const r = await rig({}); rigs.push(r);
 let timedOut = false;
 r.ctx.shellRun = async (command, options) => {
  if (!timedOut && command === "test -f src/feature.ts") {
   timedOut = true;
   return { code: -1, stdout: "", stderr: "supervisor timeout", timedOut: true };
  }
  return runCmd("/bin/sh", ["-c", command], options);
 };
 expect((await runNode("20", r.ctx)).status).toBe("awaiting-merge");
 const checkpoint = nodeCheckpoint(context(r));
 if (checkpoint === null) throw new Error("missing accepted checkpoint");
 expect(checkpoint.evidence).toContainEqual({ sha: checkpoint.sha, kind: "tests-gate", result: "passed", detail: "test -f src/feature.ts" });
 expect(checkpoint.evidence.some(evidence => evidence.kind === "tests" && evidence.result === "passed")).toBe(true);
});

test("an unreadable checkpoint parks with local recovery instead of losing the durability failure", async () => {
 const r = await fixture();
 await runNode("20", r.ctx);
 r.journal.setHealth("node-progress:acme/widgets#20", "{invalid-json");
 r.journal.updateWorker("20", "acme/widgets", { status: "parked", pid: null });
 const outcome = await runNode("20", r.ctx);
 expect(outcome.status).toBe("parked");
 expect(outcome.detail).toContain("durability failure");
 expect(outcome.detail).toContain("local recovery:");
 expect(r.journal.nodeProgress("acme/widgets", "20")).toBe("{invalid-json");
});

async function researchFixture(scenario: "findings" | "outage" | "restricted-file") {
 const r = await rig({}); rigs.push(r);
 const path = join(r.dir, "data/acme__widgets-node-20.json");
 const node = JSON.parse(readFileSync(path, "utf8"));
 node.node.kind = "research";
 node.node.probes = [{ type: "git-ref-exists", ref: "research/progress-20" }];
 writeFileSync(path, JSON.stringify(node));
 let sha = "";
 r.ctx.worker = async (_prompt, options) => {
  const cwd = options.cwd!;
  writeFileSync(join(cwd, "findings.md"), "# Research progress\n\nCommitted findings before worker failure.\n");
  if (scenario === "restricted-file") writeFileSync(join(cwd, "unauthorized.ts"), "export const unauthorized = true;\n");
  await git(cwd, ["add", "-A"]);
  await git(cwd, ["commit", "-m", "research progress before failure"]);
  sha = await git(cwd, ["rev-parse", "HEAD"]);
  if (scenario === "outage") renameSync(r.origin, `${r.origin}-unavailable`);
  return { code: 1, stdout: "", stderr: "worker interrupted after commit" };
 };
 return Object.assign(r, { committed: () => sha });
}

for (const scenario of ["findings", "outage", "restricted-file"] as const) test(`research failure preserves only findings through its existing policy (${scenario})`, async () => {
 const r = await researchFixture(scenario);
 const outcome = await runNode("20", r.ctx);
 const sha = r.committed();
 const raw = r.journal.nodeProgress("acme/widgets", "20");
 if (raw === null) throw new Error("research checkpoint missing");
 const checkpoint = JSON.parse(raw);
 expect(checkpoint).toMatchObject({ sha, branch: "research/progress-20", phase: "research" });
 expect(checkpoint.evidence).toContainEqual(expect.objectContaining({ sha, kind: "research-worker", result: "failed" }));
 expect(r.github.prs.size).toBe(0);
 if (scenario === "findings") {
  expect(outcome.status).toBe("failed");
  expect(await r.github.sha("research/progress-20")).toBe(sha);
  expect(checkpoint.preservedSha).toBe(sha);
 } else {
  expect(outcome.status).toBe("parked");
  expect(outcome.detail).toContain("durability failure");
  expect(outcome.detail).toContain("local recovery:");
  if (scenario === "restricted-file") {
   expect(outcome.detail).toContain("only findings.md");
   expect(await r.github.sha("research/progress-20")).toBe("");
  }
  expect(checkpoint.preservedSha).toBeNull();
 }
});

test("a fresh research clone recovers partial findings and requires worker completion before CI", async () => {
 const r = await researchFixture("findings");
 expect((await runNode("20", r.ctx)).status).toBe("failed");
 const sha = r.committed();
 r.journal.close();
 renameSync(r.canonical, `${r.canonical}-unavailable`);
 const fresh = join(r.dir, "fresh-research");
 await git(r.dir, ["clone", r.origin, fresh]);
 const journal = new Journal(join(r.dir, "fresh-research.sqlite"));
 r.journal = journal;
 r.ctx.journal = journal;
 r.ctx.map.canonical = fresh;
 r.ctx.researchCiTiming = { settleMs: 0, pollMs: 1, timeoutMs: 1000 };
 let workers = 0;
 r.ctx.worker = async (_prompt, options) => {
  workers++;
  expect(await git(options.cwd!, ["rev-parse", "HEAD"])).toBe(sha);
  expect(readFileSync(join(options.cwd!, "findings.md"), "utf8")).toContain("Committed findings before worker failure");
  return { code: 0, stdout: "research finished after reviewing preserved findings", stderr: "" };
 };
 journal.upsertWorker({ nodeId: "20", repo: "acme/widgets", root: 1, status: "claimed", lane: "research" });
 const outcome = await runNode("20", r.ctx);
 expect(workers).toBe(1);
 expect(r.github.prs.size).toBe(1);
 expect(journal.listNodeEvents("acme/widgets", "20").some(event => event.kind === "ci-passed")).toBe(true);
 expect(JSON.parse(journal.nodeProgress("acme/widgets", "20") ?? "{}")).toMatchObject({ sha, preservedSha: sha, phase: "close" });
 expect(outcome.detail).not.toContain("durability failure");
});

test("research draft resume preserves and checks its local descendant before CI", async () => {
 const r = await researchFixture("findings");
 expect((await runNode("20", r.ctx)).status).toBe("failed");
 const branch = "research/progress-20";
 const draft = await r.github.createDraftPr("acme/widgets", { head: branch, base: "main", title: "Findings", body: "Findings" });
 r.journal.updateWorker("20", "acme/widgets", { prNumber: draft.iid, status: "parked", pid: null });
 const worktree = r.journal.getWorker("20", "acme/widgets")!.worktree!;
 writeFileSync(join(worktree, "findings.md"), "# Updated committed findings\n");
 await git(worktree, ["add", "findings.md"]);
 await git(worktree, ["commit", "-m", "additional findings before park"]);
 const sha = await git(worktree, ["rev-parse", "HEAD"]);
 r.ctx.researchCiTiming = { settleMs: 0, pollMs: 1, timeoutMs: 1000 };
 let completions = 0;
 r.ctx.worker = async (_prompt, options) => {
  completions++;
  expect(await git(options.cwd!, ["rev-parse", "HEAD"])).toBe(sha);
  return { code: 0, stdout: "verified additional findings are complete", stderr: "" };
 };
 const checked: string[] = [];
 const verdict = r.github.ciVerdictFor.bind(r.github);
 const ci = spyOn(r.github, "ciVerdictFor").mockImplementation(async (repo, head, token, purpose) => {
  checked.push(head);
  expect(await r.github.sha(branch)).toBe(sha);
  return verdict(repo, head, token, purpose);
 });
 try {
  const outcome = await runNode("20", r.ctx);
  expect(outcome.detail).not.toContain("durability failure");
  expect(checked.length).toBeGreaterThan(0);
  expect(completions).toBe(1);
  expect(checked.every(head => head === sha)).toBe(true);
  expect(JSON.parse(r.journal.nodeProgress("acme/widgets", "20") ?? "{}").evidence).toContainEqual(expect.objectContaining({ sha, kind: "research-ci", result: "passed" }));
  expect(await r.github.sha(branch)).toBe(sha);
  expect(JSON.parse(r.journal.nodeProgress("acme/widgets", "20") ?? "{}")).toMatchObject({ sha, preservedSha: sha });
  expect(r.github.prs.size).toBe(1);
 } finally { ci.mockRestore(); }
});

for (const result of ["failed", "unknown"] as const) test(`same-SHA ${result} tests invalidate the old accepted gate`, async () => {
 const r = await rig({}); rigs.push(r);
 expect((await runNode("20", r.ctx)).status).toBe("awaiting-merge");
 const ctx = context(r);
 const sha = nodeCheckpoint(ctx)!.sha;
 await checkpointNode(ctx, { sha, evidence: { sha, kind: "tests", result, detail: "a later test result" } });
 expect(nodeCheckpoint(ctx)?.evidence.some(evidence => evidence.kind === "tests-gate")).toBe(false);
 let runs = 0;
 r.ctx.shellRun = async () => { runs++; return { code: 1, stdout: "", stderr: "still failing" }; };
 r.journal.updateWorker("20", "acme/widgets", { status: "parked", pid: null });
 const resumed = await runNode("20", r.ctx);
 expect(resumed.status).toBe("failed");
 expect(runs).toBeGreaterThan(0);
 expect(r.calls).toHaveLength(1);
});

test("a recorded rebase after a checkpoint crash preserves the new SHA without old evidence", async () => {
 const r = await fixture();
 await runNode("20", r.ctx);
 const ctx = context(r);
 const saved = nodeCheckpoint(ctx)!;
 await git(ctx.worktree, ["commit", "--amend", "-m", "recorded rebase with identical tree"]);
 const rebased = await git(ctx.worktree, ["rev-parse", "HEAD"]);
 await git(ctx.worktree, ["push", "origin", `HEAD:refs/heads/rebased-progress`]);
 await git(r.origin, ["update-ref", `refs/heads/${ctx.branch}`, rebased]);
 r.journal.recordRebase({ repo: "acme/widgets", nodeId: "20", from: saved.sha, to: rebased, requested: true, note: "confirmed rebase before process crash" });
 await reconcileNodeProgress(ctx, await progressRemote(ctx));
 expect(nodeCheckpoint(ctx)).toMatchObject({ sha: rebased, preservedSha: rebased, evidence: [] });
});

test("remote confirmation failure retains explicit durability error instead of claiming preservation", async () => {
 const r = await fixture();
 await runNode("20", r.ctx);
 const ctx = context(r);
 const sha = nodeCheckpoint(ctx)!.sha;
 renameSync(r.origin, `${r.origin}-unavailable`);
 await expect(confirmPreservedProgress(ctx, sha)).rejects.toThrow("durability failure");
 expect(nodeCheckpoint(ctx)?.durabilityError).toContain("local recovery:");
});

test("a preservation no-op with no own commits cannot confirm a missing remote branch", async () => {
 const r = await rig({}); rigs.push(r);
 r.ctx.workerCommand = [implementWorker, "noop"];
 expect((await runNode("20", r.ctx)).status).toBe("failed");
 const ctx = context(r);
 const sha = await git(ctx.worktree, ["rev-parse", "HEAD"]);
 await expect(confirmPreservedProgress(ctx, sha)).rejects.toThrow("no remote preservation was recorded");
 expect(nodeCheckpoint(ctx)).toBeNull();
 expect(await r.github.sha(ctx.branch)).toBe("");
});

async function rebasedFixture(changedPatch = false) {
 const r = await fixture();
 await runNode("20", r.ctx);
 const ctx = context(r);
 const before = nodeCheckpoint(ctx)!;
 const cwd = ctx.worktree;
 await git(cwd, ["checkout", "-b", "advanced-base", "origin/main"]);
 writeFileSync(join(cwd, "base.txt"), "advanced base");
 await git(cwd, ["add", "."]);
 await git(cwd, ["commit", "-m", "advance base"]);
 await git(cwd, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
 await git(cwd, ["checkout", ctx.branch]);
 await git(cwd, ["rebase", "advanced-base"]);
 if (changedPatch) {
  writeFileSync(join(cwd, "src/feature.ts"), "different patch");
  await git(cwd, ["commit", "-am", "different patch", "--amend"]);
 }
 const rebased = await git(cwd, ["rev-parse", "HEAD"]);
 return { r, ctx, before, cwd, rebased };
}

async function appendCommit(cwd: string, name: string): Promise<string> {
 writeFileSync(join(cwd, name), name);
 await git(cwd, ["add", name]);
 await git(cwd, ["commit", "-m", name]);
 return git(cwd, ["rev-parse", "HEAD"]);
}

test.each(["checkpoint", "remote"])("adopt an exact external replay from %s", async position => {
 const { ctx, before, cwd, rebased } = await rebasedFixture();
 if (position === "checkpoint") await git(cwd, ["reset", "--hard", before.sha]);
 await reconcileNodeProgress(ctx, rebased);
 expect(await git(cwd, ["rev-parse", "HEAD"])).toBe(rebased);
 expect(nodeCheckpoint(ctx)).toMatchObject({ sha: rebased, preservedSha: rebased, phase: "implement", evidence: [] });
}, 60_000);

test.each([
 { changedPatch: true, dirty: false, expected: /diverges/ },
 { changedPatch: false, dirty: true, expected: /uncommitted/ },
])("external replay refuses $expected", async ({ changedPatch, dirty, expected }) => {
 const { ctx, before, cwd, rebased } = await rebasedFixture(changedPatch);
 await git(cwd, ["reset", "--hard", before.sha]);
 if (dirty) writeFileSync(join(cwd, "untracked"), "local work");
 await expect(reconcileNodeProgress(ctx, rebased)).rejects.toThrow(expected);
 expect(await git(cwd, ["rev-parse", "HEAD"])).toBe(before.sha);
 expect(nodeCheckpoint(ctx)).toEqual(before);
}, 60_000);

test.each(["checkpoint", "remote"])("extra commits require operator attestation with the worktree at %s", async position => {
 const { ctx, before, cwd } = await rebasedFixture();
 const remote = await appendCommit(cwd, "extra");
 if (position === "checkpoint") await git(cwd, ["reset", "--hard", before.sha]);
 const headBefore = await git(cwd, ["rev-parse", "HEAD"]);
 await expect(reconcileNodeProgress(ctx, remote)).rejects.toThrow(`--attest-replay ${before.sha}..${remote}`);
 expect(await git(cwd, ["rev-parse", "HEAD"])).toBe(headBefore);
 expect(nodeCheckpoint(ctx)).toEqual(before);
}, 60_000);

test.each(["authorized", "moved head", "altered patch"])("queued operator replay attestation: %s", async scenario => {
 const { r, ctx, before, cwd, rebased } = await rebasedFixture(scenario === "altered patch");
 const authorized = await appendCommit(cwd, "reviewed-extra");
 const remote = scenario === "moved head" ? await appendCommit(cwd, "later-extra") : authorized;
 await git(cwd, ["reset", "--hard", before.sha]);
 process.env.RANGER_WRITE_TEST = "ghp_write";
 const operator = { ...r.ctx, configPath: join(r.dir, "ranger.yaml"), hostLoad: () => ({ load: 1000, cores: 1 }) };
 await expect(resumeNode("20", "acme/widgets#1", operator, { whenFree: true, attestReplay: `${rebased}..${authorized}` })).rejects.toThrow("does not match");
 expect(nodeCheckpoint(ctx)).toEqual(before);
 const queued = await resumeNode("20", "acme/widgets#1", operator, { whenFree: true, attestReplay: `${before.sha}..${authorized}` });
 expect(queued).toMatchObject({ queued: true });
 if (scenario !== "authorized") {
  await expect(reconcileNodeProgress(ctx, remote)).rejects.toThrow(scenario === "moved head" ? /additional commit/ : /diverges/);
  expect(await git(cwd, ["rev-parse", "HEAD"])).toBe(before.sha);
  return;
 }
 await reconcileNodeProgress(ctx, authorized);
 expect(await git(cwd, ["rev-parse", "HEAD"])).toBe(authorized);
 expect(nodeCheckpoint(ctx)).toMatchObject({ sha: authorized, preservedSha: authorized, phase: "implement", evidence: [] });
 expect(nodeCheckpoint(ctx)?.attestedReplayHead).toBeUndefined();
}, 60_000);

test("an immediate operator resume carries the attestation to the reserved generation", async () => {
 const { r, ctx, before, cwd } = await rebasedFixture();
 const head = await appendCommit(cwd, "extra");
 process.env.RANGER_WRITE_TEST = "ghp_write";
 const started = await resumeNode("20", "acme/widgets#1", {
  ...r.ctx, configPath: join(r.dir, "ranger.yaml"), spawnRunNode: async () => process.pid,
 }, { attestReplay: `${before.sha}..${head}` });
 expect(started).toMatchObject({ kind: "started" });
 const worker = context(r);
 expect(worker.generation).toBeGreaterThan(ctx.generation);
 await reconcileNodeProgress(worker, head);
 expect(nodeCheckpoint(worker)).toMatchObject({ sha: head, evidence: [] });
}, 60_000);

test.each(["operator", "mixed"])("a parked replay wakes once and verifies the %s push history", async actor => {
 const { r, ctx, before, cwd } = await rebasedFixture();
 const head = await appendCommit(cwd, "extra");
 await git(cwd, ["push", "--force", "origin", ctx.branch]);
 const repo = ctx.map.repo, id = ctx.node.ref.id;
 r.ctx.config.principal.login = "alice";
 const calls: OperatorPushRange[] = [];
 const forge = Object.assign(r.github, { operatorPushRefusal: async (range: OperatorPushRange) => {
  calls.push(range);
  return actor === "operator" ? null : "GitHub attributes the push to Bob; expected Alice";
 } });
 const pr = await forge.createDraftPr(repo, { head: ctx.branch, base: "main", title: "fixture", body: "" });
 r.journal.updateWorker(id, repo, { status: "parked", phase: "review", prNumber: pr.iid,
  outcome: `worktree ${head} diverges from checkpoint ${before.sha}; reconcile both before resuming` });
 const desk = () => runMergeDesk({ ...r.ctx, github: forge, spawn: async () => process.pid });
 await desk();
 expect(r.journal.getResume(repo, id)?.reason).toBe("checkpoint-replay");
 process.env.RANGER_WRITE_TEST = "ghp_write";
 const started = await processResumeQueue({ ...r.ctx, configPath: join(r.dir, "ranger.yaml"), github: forge,
  spawnRunNode: async () => process.pid }, [{ map: ctx.map, token: "ghp_write", botIdentity: r.ctx.botIdentity, errors: [] }], new Set(), () => {});
 expect(started).toHaveLength(1);
 const worker = context(r);
 if (actor === "operator") {
  await reconcileNodeProgress(worker, head);
  expect(nodeCheckpoint(worker)).toMatchObject({ sha: head, evidence: [] });
 } else {
  await expect(reconcileNodeProgress(worker, head)).rejects.toThrow("Bob");
  expect(nodeCheckpoint(worker)).toEqual(before);
  r.journal.updateWorker(id, repo, { status: "parked", outcome: "checkpoint replay needs operator: Bob" });
  for (let tick = 0; tick < 12; tick++) await desk();
  expect(r.journal.getResume(repo, id)).toBeNull();
 }
 expect(calls).toEqual([{ repo, operator: "alice", branch: ctx.branch, from: before.sha, to: head }]);
}, 60_000);

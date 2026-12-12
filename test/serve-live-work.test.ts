import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewCapOutcome, journalOutcome } from "../src/outcomes.ts";
import { completeRecovery, nodeRecoveryScope, recordRecovery, recoveryReason } from "../src/recovery.ts";
import { loadConfig } from "../src/config.ts";
import { Journal, type WorkerPatch } from "../src/journal.ts";
import { ServeReader, servedMaps, stateFromJournal } from "../src/serve.ts";

import type { PrView } from "../src/serve-parked.ts";

const repo = "example/project";
const at = new Date("2026-12-12T10:00:00.000Z");
const later = new Date(at.getTime() + 360_000);
const checking: PrView = {
 number: 18, url: "https://github.com/example/project/pull/18", state: "open", merged: false,
 draft: false, headSha: "b".repeat(40), mergeable: true, ci: "pending", ciSource: "checks", readAt: later.toISOString(),
};
const cleanup: (() => void)[] = [];

afterEach(() => {
 for (const dispose of cleanup.splice(0)) dispose();
});

function fixture(autoMerge = true) {
 const dir = mkdtempSync(join(tmpdir(), "ranger-live-work-"));
 const path = join(dir, "ranger.yaml");
 const journalPath = join(dir, "state.sqlite");
 writeFileSync(path, JSON.stringify({ maps: [{ repo, root: 1, walk: "full", autoMerge }], state: { journalPath } }));
 const { config } = loadConfig(path, {});
 const maps = servedMaps(config);
 const reader = new ServeReader(config, maps, journalPath);
 const journal = new Journal(journalPath);
 cleanup.push(() => { journal.close(); rmSync(dir, { recursive: true }); });
 function start(nodeId: string, patch: WorkerPatch = {}) {
  journal.insertWorker({ repo, root: 1, nodeId, status: "parked" });
  expect(journal.reserveWorker(journal.getWorker(nodeId, repo)!, {}, at)).not.toBeNull();
  if (Object.keys(patch).length > 0) journal.updateWorker(nodeId, repo, patch);
 }
 return { reader, journal, start, state: (now = later) => stateFromJournal(config, maps, reader, now) };
}

test("polling a live or stale process preserves actual attempt evidence", () => {
 const { state, start, journal } = fixture();
 expect(state().liveWorkVersion).toBe(1);
 start("1", { status: "running", pid: process.pid, phase: "review", prNumber: 42, worktree: "/private/sentinel" });
 const first = state();
 expect(first.liveWorkVersion).toBe(1);
 const job = first.current[0];
 expect(job).toMatchObject({ lastEvidenceAt: at.toISOString(), stale: false, prLabel: "PR #42", phase: "review" });
 expect(job.attemptId).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
 expect(job.sessionId).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
 expect(JSON.stringify(job)).not.toContain("sentinel");
 journal.updateWorker("1", repo, { pid: 2147483647 });
 expect(state(new Date(later.getTime() + 1000)).current[0]).toEqual({ ...job, pid: 2147483647, stale: true });
});

test("principal waits match the existing cards and automated merge waits stay in current", () => {
 const { state, start, reader, journal } = fixture();
 start("7", { status: "awaiting-merge", prNumber: 17 });
 start("8", { status: "awaiting-merge", prNumber: 18, verdictSha: checking.headSha });
 start("9", { status: "parked", outcome: reviewCapOutcome({ repo, blockers: 1, majors: 0, round: 3, pr: 19 }) });
 start("10", { status: "failed" });
 const decision = recordRecovery(journal, nodeRecoveryScope(repo, "10"), {
  kind: "human", operation: "human-decision", evidence: "decision required", action: "decide",
 });
 journal.updateWorker("10", repo, { outcome: journalOutcome(recoveryReason(decision)) });
 expect(state().liveWorkVersion).toBeUndefined();
 reader.labels.set(repo + "#7", ["ranger:needs-eye"]);
 reader.labels.set(repo + "#8", []);
 reader.prs.set(repo + "#18", checking);
 const s = state();
 expect(s.liveWorkVersion).toBe(1);
 expect(s.current).toHaveLength(2);
 expect(s.needsYou).toHaveLength(3);
 const twin = s.current.find(j => j.nodeId === "7")!;
 expect(twin).toMatchObject({ waitingOn: "principal", status: "awaiting-merge" });
 expect(s.needsYou.find(n => n.nodeId === "7")).toMatchObject({
  repo, nodeId: "7", status: "awaiting-merge", attemptId: twin.attemptId, sessionId: twin.sessionId, waitingOn: "principal",
 });
 expect(s.needsYou.every(n => n.waitingOn === "principal")).toBe(true);
 expect(s.current.find(j => j.nodeId === "8")?.waitingOn).toBe("other");
});

test("an unclassified manual merge does not become an automatic or principal wait", () => {
 const { state, start, reader } = fixture(false);
 start("7", { status: "awaiting-merge", prNumber: 17 });
 reader.labels.set(repo + "#7", []);
 expect(state().liveWorkVersion).toBeUndefined();
});

test("future, failed and partial readings retain the legacy dashboard without partial coverage", () => {
 const { state, start, journal, reader } = fixture();
 start("1");
 expect(state(new Date(at.getTime() - 1)).liveWorkVersion).toBeUndefined();
 reader.lastError = "failed refresh";
 expect(state()).toMatchObject({ refreshError: "failed refresh" });
 expect(state().liveWorkVersion).toBeUndefined();
 reader.lastError = null;
 journal.upsertWorker({ repo, root: 1, nodeId: "2", status: "parked" });
 const legacy = state();
 expect(legacy.liveWorkVersion).toBeUndefined();
 expect(legacy.needsYou[0]).toMatchObject({ nodeId: "2", actions: { resume: true } });
 expect(legacy.current[0]).not.toHaveProperty("attemptId");
});

test.each(["parked", "failed"] as const)("unclassified %s does not imply a principal wait", status => {
 const { state, start } = fixture();
 start("11", { status, outcome: "unclassified error" });
 expect(state().liveWorkVersion).toBeUndefined();
 expect(state().needsYou[0]).not.toHaveProperty("waitingOn");
});

function dependencyRecovery(journal: Journal, nodeId: string) {
 recordRecovery(journal, nodeRecoveryScope(repo, nodeId), {
  kind: "dependency", operation: "fetch", evidence: "not ready", action: "retry",
 });
}

test.each(["queued", "recovering"])("a %s card cannot claim principal attention", condition => {
 const { state, start, journal } = fixture();
 start("12", { status: "parked", outcome: reviewCapOutcome({ repo, blockers: 1, majors: 0, round: 3, pr: 20 }) });
 expect(state().needsYou[0].waitingOn).toBe("principal");
 if (condition === "queued") {
  journal.enqueueResume({ nodeId: "12", root: 1, repo, lane: "headless" });
  expect(state().needsYou[0].queued).not.toBeNull();
 } else {
  dependencyRecovery(journal, "12");
 }
 expect(state().liveWorkVersion).toBeUndefined();
});

test.each(["principal", "other"])("active recovery invalidates the %s merge wait", target => {
 const { state, start, reader, journal } = fixture();
 start("8", { status: "awaiting-merge", prNumber: 18, verdictSha: checking.headSha });
 reader.labels.set(repo + "#8", target === "principal" ? ["ranger:needs-eye"] : []);
 reader.prs.set(repo + "#18", checking);
 expect(state().current[0].waitingOn).toBe(target);
 dependencyRecovery(journal, "8");
 const recovering = state();
 expect(recovering.liveWorkVersion).toBeUndefined();
 expect(recovering.current[0]).not.toHaveProperty("waitingOn");
 expect(recovering.needsYou).toHaveLength(target === "principal" ? 1 : 0);
 if (target === "principal") expect(recovering.needsYou[0]).not.toHaveProperty("waitingOn");
 completeRecovery(journal, nodeRecoveryScope(repo, "8"));
 expect(state().current[0].waitingOn).toBe(target);
});

test("a held head with no delivered merge card is not evidence of an automated wait", () => {
 const { state, start, reader } = fixture();
 start("8", { status: "awaiting-merge", prNumber: 18, verdictSha: checking.headSha });
 reader.labels.set(repo + "#8", []);
 expect(state().liveWorkVersion).toBeUndefined();
 for (const view of [
  { ...checking, mergeable: false },
  { ...checking, mergeable: null },
  { ...checking, ci: "green" as const },
  { ...checking, headSha: "c".repeat(40) },
  { ...checking, readAt: at.toISOString() },
 ]) {
  reader.prs.set(repo + "#18", view);
  expect(state().liveWorkVersion).toBeUndefined();
 }
 reader.prs.set(repo + "#18", checking);
 expect(state().current[0].waitingOn).toBe("other");
});

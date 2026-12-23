import { expect, test } from "bun:test";
import type { ChangeRequest } from "../src/forge.ts";
import { Journal } from "../src/journal.ts";
import { ciOnlyPark } from "../src/merge-desk.ts";
import { parkedReplayRange } from "../src/node-progress.ts";
import { probeRequeueCandidates } from "../src/probe-requeue.ts";
import { classifyReason, type ReasonClass } from "../src/serve-parked.ts";
import type { RangerMapConfig } from "../src/config.ts";

const REPO = "acme/widgets";
const A = "a".repeat(40);
const B = "b".repeat(40);
const HEAD = "c".repeat(40);
const probes = `browser probes failed twice at ${A.slice(0, 8)} on PR #7 (exit`;
const recovered = `CI recovered at ${A.slice(0, 8)}; the gate passes; this needs the principal's eye (ranger:needs-eye)`;

interface Read { class: ReasonClass; detail: string; ci?: true; replay?: true; requeue?: true }
const rows: [string, Read][] = [
 ["2 blocker(s) and 1 major(s) remain after 2 sage round(s) on PR #7 — good-enough is the principal's call (design §4/§7)", { class: "review cap", detail: "review cap of 2 sage round(s) reached" }],
 ["review cap reached: 2 sage round(s) on MR !7 and the head moved since the last one — a further round is the principal's call (design §4)", { class: "review cap", detail: "review cap of 2 sage round(s) reached and the head moved after the last one: the current head is unreviewed" }],
 [`${probes} 1)\nprobe failure class: assertion\nprobe failure head: ${A}\nFAILED: a.mjs · b.mjs\ntail`, { class: "probes failed", detail: "failed: a.mjs, b.mjs", replay: true }],
 [`${probes} -1)\nprobe failure class: infrastructure\nprobe failure head: ${A}\ntail`, { class: "probes failed", detail: "the run named no failed probes", replay: true, requeue: true }],
 [`${probes} 137): killed`, { class: "probes failed", detail: "the run named no failed probes", replay: true, requeue: true }],
 [`${probes} 137): killed\n[worker-start] worker start failed (no PID)`, { class: "probes failed", detail: "the run named no failed probes", replay: true, requeue: true }],
 ["merge gate failed (probes): no passing probe run recorded", { class: "probes failed", detail: "the run named no failed probes", replay: true }],
 ["merge gate failed (ci-green): CI failed: build=failure", { class: "other", detail: "merge gate failed (ci-green): CI failed: build=failure", ci: true }],
 ["merge gate failed (ci-green): build hit its rate limit", { class: "substrate capped", detail: "merge gate failed (ci-green): build hit its rate limit", ci: true }],
 ["merge gate failed (review-clean): no sage verdict", { class: "other", detail: "merge gate failed (review-clean): no sage verdict" }],
 [recovered, { class: "other", detail: recovered, ci: true }],
 [`${recovered}\n[worker-start] worker start failed (no PID)`, { class: "other", detail: recovered }],
 ["tests (bun test) failed after the worker (exit 1) — failing: a", { class: "other", detail: "tests (bun test) failed after the worker (exit 1) — failing: a", replay: true }],
 ["tests (bun test) failed after the worker (exit 1) — output tail: api hit its rate limit", { class: "substrate capped", detail: "tests (bun test) failed after the worker (exit 1) — output tail: api hit its rate limit", replay: true }],
 ["policy-blocked: a hook stopped the build pass before its first turn (rm)", { class: "policy blocked", detail: "policy-blocked: a hook stopped the build pass before its first turn (rm)" }],
 ["blocked: no export yet — resume condition: v0.13 is out (build pass; worker log: x.log)", { class: "blocked", detail: "resume once: v0.13 is out — no export yet" }],
 ["substrate claude hit its capacity limit (worker log: x.log)", { class: "substrate capped", detail: "substrate claude hit its capacity limit (worker log: x.log)" }],
 ["waiting for a quiet host: load 20.0 on 10 cores — the tests failed", { class: "host load", detail: "waiting for a quiet host: load 20.0 on 10 cores — the tests failed" }],
 [`the worktree (${A.slice(0, 8)}) has commits PR #7's head (${HEAD.slice(0, 8)}) does not contain: someone pushed to node/7 while this tree held unpushed work.`, { class: "other", detail: `the worktree (${A.slice(0, 8)}) has commits PR #7's head (${HEAD.slice(0, 8)}) does not contain: someone pushed to node/7 while this tree held unpushed work.`, replay: true }],
 [`rebase merge conflicts: the worktree (${A.slice(0, 8)}) and PR #7's head (${HEAD.slice(0, 8)}): a.ts.`, { class: "other", detail: `rebase merge conflicts: the worktree (${A.slice(0, 8)}) and PR #7's head (${HEAD.slice(0, 8)}): a.ts.` }],
 [`worktree ${A} diverges from checkpoint ${B}; reconcile both before resuming`, { class: "other", detail: `worktree ${A} diverges from checkpoint ${B}; reconcile both before resuming`, replay: true }],
 ["origin/node/7 contains the verified replay plus 1 additional commit(s)", { class: "other", detail: "origin/node/7 contains the verified replay plus 1 additional commit(s)", replay: true }],
 ["checkpoint replay needs operator: Bob", { class: "other", detail: "checkpoint replay needs operator: Bob", replay: true }],
 ["queued checkpoint replay changed before verification", { class: "other", detail: "queued checkpoint replay changed before verification", replay: true }],
 ["human recovery 1/3 exhausted; decide; evidence: 1 blocker(s) and 0 major(s) remain after 2 sage round(s) on PR #7", { class: "other", detail: "human recovery 1/3 exhausted; decide; evidence: 1 blocker(s) and 0 major(s) remain after 2 sage round(s) on PR #7" }],
 ["infrastructure recovery 1/3; next retry soon; wait; evidence: x", { class: "transient", detail: "infrastructure recovery 1/3; next retry soon; wait; evidence: x" }],
 ["dependency recovery 1/3; wait; evidence: x", { class: "blocked", detail: "dependency recovery 1/3; wait; evidence: x" }],
 ["manual resume", { class: "other", detail: "manual resume" }],
 ["", { class: "other", detail: "no outcome recorded" }],
];

test.each(rows)("a row with only text is read as before: %s", (outcome, read) => {
 const journal = new Journal(":memory:");
 try {
  const set = (phase: "review" | "awaiting-merge") => {
   journal.upsertWorker({ nodeId: "7", repo: REPO, root: 1, status: "parked", lane: "implement", prNumber: 7, phase, outcome });
   return journal.getWorker("7", REPO)!;
  };
  expect(ciOnlyPark(set("awaiting-merge"))).toBe(read.ci === true);
  const row = set("review");
  const { class: kind, detail } = classifyReason(row, [], [], 2);
  expect({ kind, detail }).toEqual({ kind: read.class, detail: read.detail });
  journal.setHealth(`node-progress:${REPO}#7`, JSON.stringify({ version: 1, repo: REPO, nodeId: "7", branch: "node/7", sha: A, phase: "review", preservedSha: A, worktree: "/w", evidence: [], durabilityError: null }));
  const range = parkedReplayRange(journal, row, { state: "open", headRef: "node/7", headSha: HEAD } as ChangeRequest);
  expect(range).toBe(read.replay === true ? `${A}..${HEAD}` : null);
  const map = { repo: REPO, root: 1, walk: "full", commands: { probe: "p" }, skip: [] as string[] } as unknown as RangerMapConfig;
  expect(probeRequeueCandidates(journal, [map], 1)).toHaveLength(read.requeue === true ? 1 : 0);
 } finally { journal.close(); }
});

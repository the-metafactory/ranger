import { afterEach, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openJournal } from "../src/journal.ts";
import { activeRecovery, nodeRecoveryScope } from "../src/recovery.ts";
import { ReviewError, SageLensFailure, sageReview } from "../src/review.ts";
import { runNode } from "../src/worker.ts";
import { fixturesBin, restoreEnv, rig, type Rig } from "./implement-rig.ts";

const REPO = "acme/widgets";
const NODE = "20";
const TIMEOUT = "codex substrate timed out after 600000ms";
const cleanup: Rig[] = [];

afterEach(() => {
 for (const r of cleanup.splice(0)) {
  r.journal.close();
  rmSync(r.dir, { recursive: true, force: true });
 }
 restoreEnv();
});

function output(sha: string, failures: { lens: string; failure: string }[], verdict = "incomplete") {
 const summary = `${failures.length} lens(es) failed to run: ${failures.map(f => f.lens).join(", ")}.`;
 const sections = failures.map(({ lens, failure }) => `### ${lens} — DID NOT RUN\n\nCoverage incomplete; re-run before merge.\n\n- **[important]** \`(lens output):0\` — **${lens}: model deviated from JSON contract**\n  ${failure}`).join("\n\n");
 return `## Sage code review — ${verdict}\n\n${summary}\n\nRound impact: behavior 0, checks 0, prose 0; unclassified impact 0; prior-round surface 0; restated from earlier rounds 0.\n\n${sections}\n\n---\n_Posted by Sage on Codex substrate._\n\n\`\`\`json\n${JSON.stringify({ verdict, summary, commit_id: sha, findings: { blockers: 0, majors: 0, nits: 0 } })}\n\`\`\``;
}

async function lensRig(failures = [{ lens: "CodeQuality", failure: TIMEOUT }], incompleteRuns: number | ((calls: string[]) => boolean) = 1, opts: Parameters<typeof rig>[0] = {}) {
 const r = await rig(opts);
 cleanup.push(r);
 const scripted = r.ctx.reviewer;
 const calls: string[] = [];
 const callsFile = join(r.dir, "sage-calls");
 const stdout = join(r.dir, "sage-output");
 process.env.SAGE_FAKE_CALLS = callsFile;
 r.ctx.reviewer = async (repo, pr, token, opts) => {
  const sha = (await r.github.getPr(repo, pr)).headSha;
  calls.push(sha);
  const incomplete = typeof incompleteRuns === "number" ? calls.length <= incompleteRuns : incompleteRuns(calls);
  if (!incomplete) {
   if (scripted === undefined) throw new Error("rig reviewer missing");
   return scripted(repo, pr, token, opts);
  }
  writeFileSync(stdout, output(sha, failures));
  process.env.SAGE_FAKE_MODE = "output";
  process.env.SAGE_FAKE_OUTPUT = stdout;
  process.env.SAGE_FAKE_EXIT = "2";
  return sageReview(repo, pr, token, { ...opts, command: join(fixturesBin, "fake-sage"), retry: { sleep: () => Promise.resolve() } });
 };
 return { r, calls, callsFile, stdout };
}

test.each([TIMEOUT, "claude extraction failed (no-json)\n  - json: no JSON found", "codex extraction recovered JSON but it is not lens-shaped (no `summary` or `findings` field)"])("a failed lens retries once and uses the complete review: %s", async failure => {
 const { r, calls } = await lensRig([{ lens: "CodeQuality", failure }]);
 const outcome = await runNode(NODE, r.ctx);
 expect(outcome.status).toBe("awaiting-merge");
 expect(calls).toHaveLength(2);
 expect(new Set(calls).size).toBe(1);
 expect(r.journal.getWorker(NODE, REPO)?.reviewRound).toBe(1);
 expect(activeRecovery(r.journal, nodeRecoveryScope(REPO, NODE))).toBeNull();
 expect(r.github.comments.get(1)?.filter(c => c.body.includes("ranger:review"))).toHaveLength(1);
}, 60_000);

test("two incomplete reviews park with every failed lens and spend no unknown recovery", async () => {
 const { r, calls, callsFile } = await lensRig([
  { lens: "CodeQuality", failure: TIMEOUT },
  { lens: "TypeSafe", failure: "claude extraction failed (no-json)" },
 ], Infinity);
 const outcome = await runNode(NODE, r.ctx);
 expect(outcome.status).toBe("parked");
 expect(calls).toHaveLength(2);
 expect(readFileSync(callsFile, "utf8")).toBe("call\ncall\n");
 expect(outcome.detail).toContain(`Sage lens CodeQuality did not run twice at ${calls[0]}: ${TIMEOUT}`);
 expect(outcome.detail).toContain("TypeSafe");
 expect(outcome.detail).toContain("claude extraction failed");
 expect(outcome.detail).not.toContain("unknown recovery");
 expect(activeRecovery(r.journal, nodeRecoveryScope(REPO, NODE))).toBeNull();
 expect(r.journal.listResumeQueue()).toEqual([]);
 expect(r.github.prs.get(1)?.draft).toBe(true);
 expect(r.github.comments.get(1)?.some(c => c.body.includes("ranger:review"))).not.toBe(true);
}, 60_000);

test("an incomplete result with a non-execution lens error retains unknown recovery", async () => {
 const { r, calls } = await lensRig([{ lens: "CodeQuality", failure: "unexpected review configuration" }], Infinity);
 const outcome = await runNode(NODE, r.ctx);
 expect(outcome.status).toBe("parked");
 expect(calls).toHaveLength(1);
 expect(outcome.detail).toContain("unknown recovery 1/3 exhausted");
}, 60_000);

test("a mix of execution and other lens errors keeps unknown recovery", async () => {
 const { r, calls } = await lensRig([
  { lens: "CodeQuality", failure: TIMEOUT },
  { lens: "TypeSafe", failure: "invalid configuration" },
 ], Infinity);
 expect((await runNode(NODE, r.ctx)).detail).toContain("unknown recovery 1/3 exhausted");
 expect(calls).toHaveLength(1);
}, 60_000);

test("a resumed review cannot reserve another retry at the same head after reopening the journal", async () => {
 const { r, calls } = await lensRig(undefined, Infinity);
 expect((await runNode(NODE, r.ctx)).status).toBe("parked");
 r.journal.close();
 r.journal = openJournal(r.ctx.config);
 r.ctx.journal = r.journal;
 r.journal.updateWorker(NODE, REPO, { status: "claimed", startedAt: null, pid: null });
 expect((await runNode(NODE, r.ctx)).status).toBe("parked");
 expect(calls).toHaveLength(3);
 expect(new Set(calls).size).toBe(1);
 expect(r.journal.listNodeEvents(REPO, NODE).filter(e => e.detail?.includes("retrying Sage once"))).toHaveLength(1);
 expect(activeRecovery(r.journal, nodeRecoveryScope(REPO, NODE))).toBeNull();
}, 60_000);

test("a complete changes-requested verdict after the retry still goes through the fix and review gates", async () => {
 const { r, calls } = await lensRig(undefined, 1, { blockers: [1, 0] });
 expect((await runNode(NODE, r.ctx)).status).toBe("awaiting-merge");
 expect(calls).toHaveLength(3);
 expect(calls[0]).toBe(calls[1]);
 expect(calls[2]).not.toBe(calls[1]);
 expect(r.journal.getWorker(NODE, REPO)?.reviewRound).toBe(2);
 expect(r.github.comments.get(1)?.filter(c => c.body.includes("ranger:review"))).toHaveLength(2);
}, 60_000);

test("a new head gets its own single retry", async () => {
 const { r, calls } = await lensRig(undefined, calls => calls.filter(sha => sha === calls.at(-1)).length === 1, { blockers: [1, 0] });
 expect((await runNode(NODE, r.ctx)).status).toBe("awaiting-merge");
 expect(calls).toHaveLength(4);
 expect(calls[0]).toBe(calls[1]);
 expect(calls[2]).toBe(calls[3]);
 expect(calls[2]).not.toBe(calls[0]);
}, 60_000);

test("a generic failure on the retry retains unknown recovery", async () => {
 const { r, calls } = await lensRig();
 const reviewer = r.ctx.reviewer;
 let invocations = 0;
 r.ctx.reviewer = async (...args) => {
  if (++invocations === 2) process.env.SAGE_FAKE_EXIT = "3";
  if (invocations === 2) return sageReview(args[0], args[1], args[2], { ...args[3], command: join(fixturesBin, "fake-sage") });
  if (reviewer === undefined) throw new Error("reviewer missing");
  return reviewer(...args);
 };
 expect((await runNode(NODE, r.ctx)).detail).toContain("unknown recovery 1/3 exhausted");
 expect(invocations).toBe(2);
 expect(calls).toHaveLength(1);
}, 60_000);

test("an incomplete review at a different head parks without retrying or passing a gate", async () => {
 const { r, calls } = await lensRig();
 r.ctx.reviewer = () => Promise.reject(new SageLensFailure("b".repeat(40), [{ lens: "CodeQuality", failure: TIMEOUT }]));
 const outcome = await runNode(NODE, r.ctx);
 expect(outcome.status).toBe("parked");
 expect(outcome.detail).toContain("the head moved during review");
 expect(calls).toEqual([]);
 expect(r.github.prs.get(1)?.draft).toBe(true);
 expect(r.journal.listNodeEvents(REPO, NODE).some(e => e.detail?.includes("retrying Sage once"))).toBe(false);
}, 60_000);

test.each([
 { name: "no failed-lens sections", edit: (text: string) => text.replace("### CodeQuality — DID NOT RUN", "### Coverage unavailable"), code: 2 },
 { name: "a missing failed lens", edit: (text: string) => text.replaceAll("1 lens(es) failed to run: CodeQuality.", "2 lens(es) failed to run: CodeQuality, TypeSafe."), code: 2 },
 { name: "unavailable prior coverage", edit: (text: string) => text.replace("Round impact:", "Prior-round surface coverage is unavailable.\nRound impact:"), code: 2 },
 { name: "an additional incomplete cause", edit: (text: string) => text.replaceAll("1 lens(es) failed to run:", "Coverage missing; 1 lens(es) failed to run:"), code: 2 },
 { name: "a malformed verdict", edit: (text: string) => text.replace('"blockers":0', '"blockers":"zero"'), code: 2 },
 { name: "an incomplete verdict on exit 1", edit: (text: string) => text, code: 1 },
 { name: "an incomplete verdict on exit 0", edit: (text: string) => text, code: 0 },
 { name: "a different verdict on exit 2", edit: (text: string) => text.replaceAll("incomplete", "approved"), code: 2 },
])("the adapter does not classify $name as a retryable lens failure", async ({ edit, code }) => {
 const r = await rig({});
 cleanup.push(r);
 const path = join(r.dir, "output");
 writeFileSync(path, edit(output("a".repeat(40), [{ lens: "CodeQuality", failure: TIMEOUT }])));
 Object.assign(process.env, { SAGE_FAKE_MODE: "output", SAGE_FAKE_OUTPUT: path, SAGE_FAKE_EXIT: String(code) });
 const error: unknown = await sageReview(REPO, 7, "fixture-token", { command: join(fixturesBin, "fake-sage"), substrate: "codex" }).catch((error: unknown) => error);
 expect(error).toBeInstanceOf(ReviewError);
 expect(error).not.toBeInstanceOf(SageLensFailure);
}, 60_000);

test("real findings alongside a failed lens still allow the execution retry", async () => {
 const r = await rig({});
 cleanup.push(r);
 const path = join(r.dir, "output");
 const rendered = output("a".repeat(40), [{ lens: "CodeQuality", failure: TIMEOUT }]);
 writeFileSync(path, rendered.replaceAll("1 lens(es) failed to run:", "3 finding(s): 1 blocker, 2 important; 1 lens(es) failed to run:"));
 Object.assign(process.env, { SAGE_FAKE_MODE: "output", SAGE_FAKE_OUTPUT: path, SAGE_FAKE_EXIT: "2" });
 await expect(sageReview(REPO, 7, "fixture-token", { command: join(fixturesBin, "fake-sage"), substrate: "codex" })).rejects.toBeInstanceOf(SageLensFailure);
}, 60_000);

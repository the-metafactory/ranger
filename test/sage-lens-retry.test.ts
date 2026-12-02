import { afterEach, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { activeRecovery, nodeRecoveryScope } from "../src/recovery.ts";
import { sageReview } from "../src/review.ts";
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

async function lensRig(failures = [{ lens: "CodeQuality", failure: TIMEOUT }], incompleteRuns = 1) {
 const r = await rig({});
 cleanup.push(r);
 const scripted = r.ctx.reviewer;
 const calls: string[] = [];
 const callsFile = join(r.dir, "sage-calls");
 const stdout = join(r.dir, "sage-output");
 process.env.SAGE_FAKE_CALLS = callsFile;
 r.ctx.reviewer = async (repo, pr, token, opts) => {
  const sha = (await r.github.getPr(repo, pr)).headSha;
  calls.push(sha);
  if (calls.length > incompleteRuns) {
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

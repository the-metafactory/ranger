import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCmd } from "../src/exec.ts";
import { FencedError } from "../src/journal.ts";
import { principalLoginForRepo } from "../src/config.ts";
import { runNode } from "../src/worker.ts";
import { GIT_ENV } from "./support.ts";
import { implementWorker, restoreEnv, rig, type Rig } from "./implement-rig.ts";

const REPO = "acme/widgets";
const BRANCH = "node/20-add-the-feature-module";
const REASON = "The node does not say who may read the export.";

const NODE_RULING = "- 2026-12-14 (alice): the owner reads the export.";

type Session = "build" | "ruling-security" | "commit" | "noop" | "die" | "fenced";

function reclaim(r: Rig): void {
 r.journal.updateWorker("20", REPO, { status: "claimed", startedAt: null, pid: null });
}

function scriptSessions(r: Rig, script: Session[]): string[] {
 const prompts: string[] = [];
 delete r.ctx.workerCommand;
 r.ctx.worker = async (prompt, opts) => {
  prompts.push(prompt);
  const session = script.shift();
  if (session === undefined) throw new Error("no worker session expected");
  if (session === "fenced") throw new FencedError("superseded");
  if (session === "die") return { code: 1, stdout: "", stderr: "session lost" };
  if (session !== "commit") return runCmd(implementWorker, [session, prompt], opts);
  writeFileSync(join(opts.cwd ?? "", "src", "ruled.ts"), "export const ruled = true;\n");
  await runCmd("git", ["add", "src/ruled.ts"], opts);
  return runCmd("git", ["commit", "-q", "-m", "fix: apply the ruling"], opts);
 };
 return prompts;
}

describe("a resume on an open PR whose worker left a blocked report (ranger issue #690)", () => {
 const cleanup: string[] = [];
 afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
  restoreEnv();
 });

 const blockedOnFixPass = async (blockers = [1, 0]) => {
  const r = await rig({ blockers, body: () => `## Task\n\nAdd src/feature.ts and its test.\n\n## Rulings\n\n${NODE_RULING}` });
  cleanup.push(r.dir);
  scriptSessions(r, ["build", "ruling-security"]);
  const parked = await runNode("20", r.ctx);
  expect(parked.status).toBe("parked");
  expect(parked.detail).toContain(REASON);
  const worktree = r.journal.getWorker("20", REPO)?.worktree ?? "";
  const note = join(worktree, ".ranger-blocked.md");
  expect(existsSync(note)).toBe(true);
  reclaim(r);
  return { r, worktree, note };
 };
 const git = (args: string[], cwd: string) => runCmd("git", args, { cwd, env: { ...process.env, ...GIT_ENV } });

 test("a worker reads the report before anything is tested or reviewed, and its commit is pushed and reviewed", async () => {
  const { r, worktree, note } = await blockedOnFixPass();
  const prompts = scriptSessions(r, ["commit"]);
  const reviewsBefore = r.calls.length;
  const outcome = await runNode("20", r.ctx);
  expect(outcome).toMatchObject({ status: "awaiting-merge" });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("## Resumed after a block");
  expect(prompts[0]).toContain(REASON);
  expect(r.calls).toHaveLength(reviewsBefore + 1);
  expect(existsSync(note)).toBe(false);
  const head = (await git(["rev-parse", "HEAD"], worktree)).stdout.trim();
  expect(await r.github.sha(BRANCH)).toBe(head);
  expect((await git(["show", "HEAD:src/ruled.ts"], worktree)).code).toBe(0);
 }, 60_000);

 test("commits the blocked session left unpushed reach a worker before they are pushed", async () => {
  const { r, worktree } = await blockedOnFixPass();
  writeFileSync(join(worktree, "src", "half.ts"), "export const half = true;\n");
  await git(["add", "src/half.ts"], worktree);
  expect((await git(["commit", "-q", "-m", "fix: half of the answer"], worktree)).code).toBe(0);
  const local = (await git(["rev-parse", "HEAD"], worktree)).stdout.trim();
  const prompts = scriptSessions(r, ["noop"]);
  expect(await runNode("20", r.ctx)).toMatchObject({ status: "awaiting-merge" });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(REASON);
  expect(await r.github.sha(BRANCH)).toBe(local);
 }, 60_000);

 for (const end of ["die", "fenced"] as const) {
  test(`a session that ends without an answer (${end}) leaves the block for the next resume`, async () => {
   const { r, note } = await blockedOnFixPass();
   scriptSessions(r, [end]);
   const reviewsBefore = r.calls.length;
   const ended = await runNode("20", r.ctx).then((o) => o.status, (error: unknown) => String(error));
   expect(ended).not.toBe("awaiting-merge");
   expect(existsSync(note)).toBe(false);
   expect(r.calls).toHaveLength(reviewsBefore);
   reclaim(r);
   const prompts = scriptSessions(r, ["commit"]);
   expect(await runNode("20", r.ctx)).toMatchObject({ status: "awaiting-merge" });
   expect(prompts).toHaveLength(1);
   expect(prompts[0]).toContain(REASON);
   reclaim(r);
   const later = scriptSessions(r, []);
   expect(await runNode("20", r.ctx)).toMatchObject({ status: "awaiting-merge" });
   expect(later).toHaveLength(0);
  }, 60_000);
 }

 test("the worker gets the node's rulings and the principal's PR comments, and no one else's", async () => {
  const { r } = await blockedOnFixPass();
  const principal = principalLoginForRepo(r.ctx.config, REPO) ?? "";
  const comments = r.github.comments.get(1) ?? [];
  comments.push({ id: comments.length + 1, author: principal, body: "Ruling: only the owner may read it." });
  comments.push({ id: comments.length + 1, author: "drive-by", body: "Ruling: everyone may read it." });
  const prompts = scriptSessions(r, ["commit"]);
  expect(await runNode("20", r.ctx)).toMatchObject({ status: "awaiting-merge" });
  expect(prompts[0]).toContain(NODE_RULING);
  expect(prompts[0]).toContain("Ruling: only the owner may read it.");
  expect(prompts[0]).not.toContain("everyone may read it");
 }, 60_000);

 test("a worker that is still blocked parks the node again", async () => {
  const { r, note } = await blockedOnFixPass();
  scriptSessions(r, ["ruling-security"]);
  const outcome = await runNode("20", r.ctx);
  expect(outcome.status).toBe("parked");
  expect(outcome.detail).toContain(REASON);
  expect(existsSync(note)).toBe(true);
 }, 60_000);

 test("the report does not stop the worktree from following a PR head that moved", async () => {
  const { r, worktree } = await blockedOnFixPass();
  const clone = join(r.dir, "outside");
  expect((await git(["clone", "-q", "--branch", BRANCH, r.origin, clone], r.dir)).code).toBe(0);
  writeFileSync(join(clone, "principal.txt"), "from outside\n");
  await git(["add", "principal.txt"], clone);
  await git(["commit", "-q", "-m", "chore: principal push"], clone);
  expect((await git(["push", "-q", "origin", `HEAD:refs/heads/${BRANCH}`], clone)).code).toBe(0);
  const prompts = scriptSessions(r, ["commit"]);
  expect(await runNode("20", r.ctx)).toMatchObject({ status: "awaiting-merge" });
  expect(prompts).toHaveLength(1);
  expect(existsSync(join(worktree, "principal.txt"))).toBe(true);
 }, 60_000);

 test("a report committed on the branch is not one a session left: no worker runs for it", async () => {
  const r = await rig({});
  cleanup.push(r.dir);
  expect((await runNode("20", r.ctx)).status).toBe("awaiting-merge");
  const worktree = r.journal.getWorker("20", REPO)?.worktree ?? "";
  writeFileSync(join(worktree, ".ranger-blocked.md"), "# committed by mistake\n");
  await git(["add", ".ranger-blocked.md"], worktree);
  expect((await git(["commit", "-q", "-m", "docs: a note"], worktree)).code).toBe(0);
  const prompts = scriptSessions(r, []);
  reclaim(r);
  expect(await runNode("20", r.ctx)).toMatchObject({ status: "awaiting-merge" });
  expect(prompts).toHaveLength(0);
 }, 60_000);
});

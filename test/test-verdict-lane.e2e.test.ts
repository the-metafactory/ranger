import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runCmd } from "../src/exec.ts";
import { runNode } from "../src/worker.ts";
import { workerLogFile } from "../src/worker-log.ts";
import { implementWorker, loadSequence, restoreEnv, rig, type Rig } from "./implement-rig.ts";

const REPO = "acme/widgets";
const SHARED = "printf \"\\ntest/a.test.ts:\\n(fail) shared\\n\\n 1 fail\\n\"; exit 1";

async function head(r: Rig, ...args: string[]): Promise<string> {
 return (await runCmd("git", args, { cwd: join(r.canonical, ".worktrees", "node-20") })).stdout.trim();
}

async function trail(r: Rig, since = 0): Promise<string[]> {
 const base = await head(r, "merge-base", "HEAD", "origin/main");
 const tip = await head(r, "rev-parse", "HEAD");
 const mask = (s: string) => s.replaceAll(tip, "<head>").replaceAll(tip.slice(0, 8), "<head>").replaceAll(base, "<base>").replaceAll(base.slice(0, 8), "<base>").replace(/after \d+s/g, "after Ns");
 return r.journal.listEvents(REPO, 300, "20")
  .filter((e) => e.id > since && ["reviewed", "host-killed", "host-busy-end"].includes(e.kind))
  .sort((a, b) => a.id - b.id)
  .map((e) => mask(`${e.kind}: ${e.detail ?? ""}`));
}

const lastEvent = (r: Rig) => Math.max(...r.journal.listEvents(REPO, 300, "20").map((e) => e.id));

function hostLoads(r: Rig, loads: number[]) {
 r.ctx.hostLoad = loadSequence([...loads], 10);
 r.ctx.quietHost = { pollMs: 1, maxMs: 60_000 };
}

function testRuns(r: Rig, run: (n: number, cwd: string) => { code: number; stdout: string } | string): string[] {
 const dirs: string[] = [];
 r.ctx.shellRun = async (command, opts) => {
  if (!command.startsWith("bun test")) return runCmd("/bin/sh", ["-c", command], opts);
  dirs.push(opts.cwd ?? "");
  const result = run(dirs.length, opts.cwd ?? "");
  return typeof result === "string" ? runCmd("/bin/sh", ["-c", result], opts) : { ...result, stderr: "" };
 };
 return dirs;
}

function resume(r: Rig, mode: string) {
 r.ctx.workerCommand = [implementWorker, mode];
 r.journal.updateWorker("20", REPO, { status: "claimed", startedAt: null, pid: null });
}

function testLog(r: Rig): string[] {
 const { generation } = r.journal.getWorker("20", REPO)!;
 return readFileSync(workerLogFile(r.journal.path, REPO, "20", generation), "utf8")
  .split("\n")
  .map((l) => /^===== \S+ (.*(?:supervisor test|merge base|other test steps).*)$/.exec(l)?.[1])
  .filter((l) => l !== undefined);
}

describe("the implement lane's test verdict", () => {
 const cleanup: string[] = [];
 afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
  restoreEnv();
 });


 async function lane(command: string): Promise<Rig> {
  const r = await rig({ test: command });
  cleanup.push(r.dir);
  return r;
 }

 async function unpushedBuild(): Promise<{ r: Rig; since: number }> {
  const r = await lane("bun test");
  testRuns(r, () => ({ code: 1, stdout: "no names\n" }));
  expect((await runNode("20", r.ctx)).status).toBe("failed");
  resume(r, "noop");
  return { r, since: lastEvent(r) };
 }

 test("a worker pass whose failures the merge base shares goes on, and the journal, the log and the PR say so", async () => {
  const r = await lane("bun test && test -f src/feature.ts");
  testRuns(r, () => SHARED);
  expect((await runNode("20", r.ctx)).status).toBe("awaiting-merge");
  expect((await trail(r)).slice(0, 2)).toEqual([
   "reviewed: tests (bun test && test -f src/feature.ts) at the merge base <base>, failing the same way (the other steps, test -f src/feature.ts, pass on their own): red on the merge base too, not gating: test/a.test.ts: shared",
   "reviewed: restored the worktree to <head> (reset, cleaned, reinstalled) before anything else runs in it",
  ]);
  const base = (await head(r, "merge-base", "HEAD", "origin/main")).slice(0, 8);
  expect(testLog(r)).toEqual([
   "build pass: supervisor tests (bun test && test -f src/feature.ts) — exit 1",
   `build pass: merge base ${base}: tests in a fresh checkout (bun test) — exit 1`,
   "build pass: the other test steps: tests in a fresh checkout (test -f src/feature.ts) — exit 0",
  ]);
  const tip = (await head(r, "rev-parse", "HEAD")).slice(0, 8);
  expect(r.github.prs.get(1)!.body).toContain(`- Tests: \`bun test && test -f src/feature.ts\` ran in the supervisor before every push. It passed every time but these, whose failures were not gating: at \`${tip}\` it failed only on tests its merge base \`${base}\` fails too (\`test/a.test.ts: shared\`); the other steps, \`test -f src/feature.ts\`, passed on their own.\n`);
 });

 test("a worker pass whose busy-host retry passes goes on from a restored worktree", async () => {
  const r = await lane("bun test");
  testRuns(r, (n) => ({ code: n === 1 ? 1 : 0, stdout: "(fail) flaky\n 1 fail\n" }));
  hostLoads(r, [2, 14, 13, 2]);
  expect((await runNode("20", r.ctx)).status).toBe("awaiting-merge");
  expect((await trail(r)).slice(0, 5)).toEqual([
   "reviewed: tests (bun test) failed on a busy host (load 14.0 on 10 cores) — retrying once, in a fresh checkout of <head>, when it quiets",
   "reviewed: the test retry waits for the host: load 13.0 on 10 cores",
   "reviewed: the test retry starts after Ns: load 2.0 on 10 cores",
   "reviewed: tests (bun test) passed on the retry in a fresh checkout",
   "reviewed: restored the worktree to <head> (reset, cleaned, reinstalled) before anything else runs in it",
  ]);
  expect(testLog(r)).toEqual([
   "build pass: supervisor tests (bun test) — exit 1",
   "build pass: supervisor test retry: tests in a fresh checkout (bun test) — exit 0",
  ]);
 });

 test("adoption never compares with the merge base: a failure the base shares goes to the worker", async () => {
  const { r, since } = await unpushedBuild();
  const dirs = testRuns(r, () => SHARED);
  const outcome = await runNode("20", r.ctx);
  expect(outcome.status).toBe("failed");
  expect(outcome.detail).toStartWith("tests (bun test) failed on the work a previous run committed (exit 1) — failing: shared — output tail: test/a.test.ts:\n(fail) shared\n\n 1 fail — the build pass after it committed nothing");
  expect(await trail(r, since)).toEqual([
   "reviewed: tests (bun test) failed on the work a previous run committed (exit 1) — failing: shared — output tail: test/a.test.ts:\n(fail) shared\n\n 1 fail — the worker continues",
  ]);
  expect(dirs).toHaveLength(1);
  expect(testLog(r)).toEqual(["adopted build: supervisor tests: tests in a fresh checkout (bun test) — exit 1"]);
 });

 test("adoption blames the branch for a retry that fails on a host busy only at its end", async () => {
  const { r, since } = await unpushedBuild();
  testRuns(r, () => ({ code: 1, stdout: "(fail) slow\n 1 fail\n" }));
  hostLoads(r, [2, 14, 2, 14]);
  expect((await runNode("20", r.ctx)).detail).toStartWith("tests (bun test) failed on the work a previous run committed (exit 1) — failing: slow");
  expect(await trail(r, since)).toEqual([
   "reviewed: adoption tests failed on a busy host (load 14.0 on 10 cores) — retrying once, in a fresh checkout of <head>, when it quiets",
   "reviewed: tests (bun test) failed on the work a previous run committed (exit 1) — failing: slow — output tail: (fail) slow\n 1 fail — the worker continues",
  ]);
  expect(r.journal.listResumeQueue()).toEqual([]);
 });

 test("adoption blames a busy host for a retry killed with no failing test", async () => {
  const { r, since } = await unpushedBuild();
  testRuns(r, () => ({ code: -1, stdout: "(pass) x\n" }));
  hostLoads(r, [2, 14, 2, 14]);
  expect((await runNode("20", r.ctx)).detail).toBe("waiting for a quiet host: load 14.0 on 10 cores — the adoption tests (bun test) on the build a previous run committed failed, and the retry was killed with no failing test while the host was busy (failing test names unavailable); a resume is queued for when the host is quiet, with no worker session meanwhile");
  expect(await trail(r, since)).toEqual([
   "reviewed: adoption tests failed on a busy host (load 14.0 on 10 cores) — retrying once, in a fresh checkout of <head>, when it quiets",
   "host-killed: the adoption test retry was killed with no failing test while the host was busy (load 14.0 on 10 cores) — it parks for a quiet host once; a second time in 24h counts",
  ]);
  expect(r.journal.listResumeQueue().map((q) => q.reason)).toEqual(["host-load"]);
 });

 test.each(["a worker pass", "an adoption"])("passing tests of %s that changed the git config are refused, and the changed state is never known good", async (what) => {
  const r = what === "an adoption" ? (await unpushedBuild()).r : await lane("bun test");
  let before: string | null = null;
  testRuns(r, () => {
   before = r.journal.knownGoodGitState(r.canonical);
   return `git -C '${r.canonical}' config http.sslVerify false`;
  });
  const outcome = await runNode("20", r.ctx);
  expect(outcome.detail).toContain("the git config or hooks changed while the worker ran");
  expect(before).not.toBeNull();
  expect(r.journal.knownGoodGitState(r.canonical)).toBe(before);
  expect(r.github.prs.size).toBe(0);
 });
});

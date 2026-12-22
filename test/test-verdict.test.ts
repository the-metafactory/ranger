import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { RunResult } from "../src/exec.ts";
import type { HostLoadReading } from "../src/host-load.ts";
import { recordWaivedTests, testsReceipt, testVerdict, type TestBench, type TestQuestion } from "../src/test-verdict.ts";
import { createCanonicalRepo, gitIn } from "./support.ts";

interface Run { command: string; label: string; where: string }
type Answer = Partial<RunResult> | ((run: Run, cwd: string) => Partial<RunResult> | Promise<Partial<RunResult>>);

const COMMAND = "bun test";
const SHARED = "test/a.test.ts:\n(fail) shared\n\n 1 fail\n";
const RED = { code: 1, stdout: SHARED };
const GREEN = { code: 0 };
const KILLED = { code: -1, stdout: "(pass) fine\n" };

let dir: string;
let canonical: string;
let worktree: string;
let sha: string;
let base: string;

beforeEach(async () => {
 dir = mkdtempSync(join(tmpdir(), "ranger-verdict-"));
 ({ canonical } = await createCanonicalRepo(dir));
 worktree = join(dir, "node");
 await gitIn(canonical)(["worktree", "add", "--quiet", "--no-track", "-b", "node/1-x", worktree, "origin/main"]);
 base = (await gitIn(worktree)(["rev-parse", "HEAD"])).trim();
 sha = await commit("feature.ts");
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

async function commit(file: string): Promise<string> {
 writeFileSync(join(worktree, file), "export {};\n");
 await gitIn(worktree)(["add", "-A"]);
 await gitIn(worktree)(["commit", "--quiet", "-m", file]);
 return (await gitIn(worktree)(["rev-parse", "HEAD"])).trim();
}

function setUp(answers: Answer[], opts: { loads?: number[]; maxMs?: number } & Partial<TestBench> = {}) {
 const { loads = [0], maxMs = 60_000, ...over } = opts;
 const queue = [...loads];
 const runs: Run[] = [];
 const events: { kind: string; detail: string }[] = [];
 const read = (): HostLoadReading => ({ load: queue.length > 1 ? queue.shift()! : queue[0], cores: 10 });
 const bench: TestBench = {
  repo: "acme/widgets",
  nodeId: "1",
  journal: {
   recordEvent: (kind, e) => { events.push({ kind, detail: e?.detail ?? "" }); },
   countEventsSince: (kind) => events.filter((e) => e.kind === kind).length,
  },
  canonical,
  worktree,
  branch: "node/1-x",
  base: "main",
  testTimeoutMs: 90_000,
  host: { read, pollMs: 1, maxMs, note: (detail) => { events.push({ kind: "host", detail }); } },
  run: async (command, cwd, { label }) => {
   const where = cwd === worktree ? "worktree" : /ranger-test-(\w+)-/.exec(cwd)![1];
   const run = { command, label, where };
   runs.push(run);
   const answer = answers[Math.min(runs.length, answers.length) - 1];
   return { code: 0, stdout: "", stderr: "", ...(typeof answer === "function" ? await answer(run, cwd) : answer) };
  },
  backend: { kind: "local", run: (_sha, local) => local() },
  ...over,
 };
 return { bench, runs, notes: () => events.filter((e) => e.kind !== "host").map((e) => `${e.kind}: ${e.detail}`), waits: () => events.filter((e) => e.kind === "host").map((e) => e.detail) };
}

const workerPass = (over: Partial<TestQuestion> = {}): TestQuestion => ({
 command: COMMAND, sha, work: { by: "worker-pass", pass: "build pass", resumed: false }, mergeBase: { baseTip: base }, hostBlamedFor: "kill-or-busy-end", ...over,
});
const adoption = (over: Partial<TestQuestion> = {}): TestQuestion => ({
 command: COMMAND, sha, work: { by: "earlier-run", pass: "build" }, mergeBase: "not-compared", hostBlamedFor: "kill", ...over,
});
const QUIET_THEN_BUSY = [2, 14, 2, 14];

describe("a passing commit", () => {
 test("a worker pass is tested once, in its worktree, which stays good", async () => {
  const { bench, runs, notes } = setUp([GREEN]);
  expect(await testVerdict(bench, workerPass())).toEqual({ kind: "passed", worktreeIsStale: false });
  expect(runs).toEqual([{ command: COMMAND, label: "build pass: supervisor tests", where: "worktree" }]);
  expect(notes()).toEqual([]);
 });

 test("an earlier run's commit is tested in a fresh checkout after its install, so the worktree is unproven", async () => {
  const at: string[] = [];
  const { bench, runs } = setUp([async (_run, cwd) => {
   at.push(basename(cwd), (await gitIn(cwd)(["rev-parse", "HEAD", "origin/main"])).trim());
   return GREEN;
  }], { install: { command: "bun install", timeoutMs: 5 } });
  expect(await testVerdict(bench, adoption())).toEqual({ kind: "passed", worktreeIsStale: true });
  expect(runs).toEqual([
   { command: "bun install", label: "adopted build: supervisor tests: install in a fresh checkout", where: "retry" },
   { command: COMMAND, label: "adopted build: supervisor tests: tests in a fresh checkout", where: "retry" },
  ]);
  expect(at.slice(0, 2)).toEqual(["canonical", `${sha}\n${base}`]);
 });
});

describe("a failure the merge base may share", () => {
 test("shared by the merge base: base-red, with the commit, the base, the names and the other steps", async () => {
  const { bench, runs, notes } = setUp([RED, RED, GREEN]);
  expect(await testVerdict(bench, workerPass({ command: "bun test && bun run lint" }))).toEqual({
   kind: "base-red", worktreeIsStale: true, waived: { head: sha, base, names: ["test/a.test.ts: shared"], rest: "bun run lint" },
  });
  expect(runs.map((r) => [r.where, r.command])).toEqual([["worktree", "bun test && bun run lint"], ["base", "bun test"], ["steps", "bun run lint"]]);
  expect(notes()).toEqual([`reviewed: tests (bun test && bun run lint) at the merge base ${base}, failing the same way (the other steps, bun run lint, pass on their own): red on the merge base too, not gating: test/a.test.ts: shared`]);
 });

 test("only on the branch: failed, naming the test, with its output", async () => {
  const { bench, notes } = setUp([RED, GREEN]);
  expect(await testVerdict(bench, workerPass())).toEqual({
   kind: "failed", failing: ["shared"], tests: { code: 1, stdout: SHARED, stderr: "" },
   detail: "tests (bun test) failed after the worker (exit 1) — failing: shared — output tail: test/a.test.ts:\n(fail) shared\n\n 1 fail",
  });
  expect(notes()).toEqual([`reviewed: tests (bun test) at the merge base ${base} passes — not red there, they gate: test/a.test.ts: shared`]);
 });

 test("not compared: the base is never run", async () => {
  const { bench, runs, notes } = setUp([RED]);
  expect(await testVerdict(bench, adoption())).toMatchObject({ kind: "failed", detail: expect.stringContaining("failed on the work a previous run committed (exit 1)") });
  expect(runs).toHaveLength(1);
  expect(notes()).toEqual([]);
 });

 test("output that names no test gets no base run", async () => {
  const { bench, runs } = setUp([{ code: 1, stdout: "Segmentation fault\n" }]);
  expect(await testVerdict(bench, workerPass({ work: { by: "worker-pass", pass: "resume", resumed: true } }))).toMatchObject({
   kind: "failed", failing: [], detail: "tests (bun test) failed on the resumed worktree (exit 1) — failing test names unavailable — output tail: Segmentation fault",
  });
  expect(runs).toHaveLength(1);
 });

 test("a worktree that moves during the base run gates", async () => {
  const { bench, notes } = setUp([RED, async () => {
   await commit("late.ts");
   return RED;
  }]);
  expect((await testVerdict(bench, workerPass())).kind).toBe("failed");
  expect(notes().at(-1)).toBe(`reviewed: tests (bun test): the worktree moved off ${sha.slice(0, 8)} during the merge-base test run — the failures gate`);
 });

 test("a base that cannot be read gates and says why", async () => {
  const unresolved = setUp([RED]);
  expect((await testVerdict(unresolved.bench, workerPass({ mergeBase: { baseTip: null } }))).kind).toBe("failed");
  expect(unresolved.notes()).toEqual(["reviewed: tests (bun test) failed; the merge-base check did not run: origin/main did not resolve before the worker ran — the failures gate"]);
  const missing = setUp([RED]);
  expect((await testVerdict(missing.bench, workerPass({ mergeBase: { baseTip: "f".repeat(40) } }))).kind).toBe("failed");
  expect(missing.notes()[0]).toStartWith(`reviewed: tests (bun test) failed; the merge-base check did not run: could not fetch ${sha.slice(0, 8)} and origin/main at ffffffff to compute the merge base (`);
 });
});

describe("a checkout that cannot be made is never a pass", () => {
 test("no clone, no base ref, a failed install, a changed checkout", async () => {
  const noClone = setUp([GREEN], { branch: "node/9-gone" });
  expect(await testVerdict(noClone.bench, adoption())).toMatchObject({ kind: "failed", detail: expect.stringContaining("could not clone for the retry") });
  expect(noClone.runs).toEqual([]);
  const badInstall = setUp([{ code: 3, stderr: "no network" }], { install: { command: "bun install", timeoutMs: 5 } });
  expect(await testVerdict(badInstall.bench, adoption())).toMatchObject({ kind: "failed", tests: { code: 3, stderr: "install for the retry failed\nno network" } });
  const changed = setUp([(_run, cwd) => {
   writeFileSync(join(cwd, "README.md"), "changed\n");
   return GREEN;
  }]);
  expect(await testVerdict(changed.bench, adoption())).toMatchObject({ kind: "failed", tests: { code: 1, stderr: expect.stringContaining("tracked content or HEAD in the retry checkout — the retry certifies nothing that gets pushed") } });
  await gitIn(canonical)(["update-ref", "-d", "refs/remotes/origin/main"]);
  const noBase = setUp([GREEN]);
  expect(await testVerdict(noBase.bench, adoption())).toMatchObject({ kind: "failed", detail: expect.stringContaining("the canonical checkout has no refs/remotes/origin/main (origin/main) to give the checkout for the retry: fetch the base there first") });
  expect(noBase.runs).toEqual([]);
 });
});

describe("a run that gave no verdict is retried once", () => {
 test("a timeout on a quiet host is retried in a fresh checkout, and a passing retry passes", async () => {
  const { bench, runs, notes } = setUp([{ code: -1, timedOut: true }, GREEN]);
  expect(await testVerdict(bench, workerPass())).toEqual({ kind: "passed", worktreeIsStale: true });
  expect(runs.map((r) => [r.where, r.label])).toEqual([["worktree", "build pass: supervisor tests"], ["retry", "build pass: supervisor test retry: tests in a fresh checkout"]]);
  expect(notes()).toEqual([
   `reviewed: tests (bun test) timed out after 90 s on a quiet host — retrying once, in a fresh checkout of ${sha.slice(0, 8)}`,
   "reviewed: tests (bun test) passed on the retry in a fresh checkout",
  ]);
 });

 test("a retry that times out again on a quiet host is the branch's failure", async () => {
  const { bench, runs } = setUp([{ code: -1, timedOut: true }]);
  expect(await testVerdict(bench, workerPass())).toMatchObject({ kind: "failed", detail: expect.stringContaining("(timed out after 90 s)") });
  expect(runs).toHaveLength(2);
 });

 test("a busy host is waited for before the first run and before the retry", async () => {
  const { bench, notes, waits } = setUp([RED, GREEN], { loads: [12, 2, 14, 13, 2] });
  expect(await testVerdict(bench, adoption())).toEqual({ kind: "passed", worktreeIsStale: true });
  expect(waits().map((w) => w.replace(/after \d+s/, "after Ns"))).toEqual([
   "the adoption test run waits for the host: load 12.0 on 10 cores",
   "the adoption test run starts after Ns: load 2.0 on 10 cores",
   "the adoption test retry waits for the host: load 13.0 on 10 cores",
   "the adoption test retry starts after Ns: load 2.0 on 10 cores",
  ]);
  expect(notes()).toEqual([`reviewed: adoption tests failed on a busy host (load 14.0 on 10 cores) — retrying once, in a fresh checkout of ${sha.slice(0, 8)}, when it quiets`]);
 });

 test("a failing run that moved HEAD is not retried", async () => {
  const { bench, runs, notes } = setUp([async () => {
   await commit("moved.ts");
   return RED;
  }], { loads: [2, 14] });
  expect((await testVerdict(bench, workerPass())).kind).toBe("failed");
  expect(runs).toHaveLength(1);
  expect(notes()).toEqual(["reviewed: tests (bun test) failed and moved HEAD — not retried"]);
 });

 test("a passing retry does not count when the worktree moved meanwhile", async () => {
  const { bench } = setUp([RED, async () => {
   await commit("moved.ts");
   return GREEN;
  }], { loads: [2, 14, 2] });
  expect(await testVerdict(bench, workerPass())).toMatchObject({ kind: "failed", tests: { code: 1, stderr: `the retry passed at ${sha.slice(0, 8)}, but the worktree moved off it meanwhile\n` } });
 });
});

describe("whose failure a busy host's retry is", () => {
 for (const [name, question] of [["a worker pass", workerPass], ["adoption", adoption]] as const) {
  test(`${name}: a retry that started busy and failed is the host's`, async () => {
   const { bench, runs } = setUp([RED], { loads: [14], maxMs: 0 });
   const verdict = await testVerdict(bench, question());
   expect(verdict).toMatchObject({ kind: "host-busy", host: { load: 14, cores: 10 }, reason: expect.stringContaining("the retry ran on a busy host too and failed (failing: shared)") });
   expect(runs).toHaveLength(2);
  });

  test(`${name}: a retry killed with no failing test on a busy host is the host's once a day`, async () => {
   const { bench, notes } = setUp([RED, KILLED, RED, KILLED], { loads: [...QUIET_THEN_BUSY, ...QUIET_THEN_BUSY] });
   expect(await testVerdict(bench, question())).toMatchObject({ kind: "host-busy", host: { load: 14, killed: true } });
   expect(notes().at(-1)).toEndWith("was killed with no failing test while the host was busy (load 14.0 on 10 cores) — it parks for a quiet host once; a second time in 24h counts");
   expect((await testVerdict(bench, question())).kind).toBe("failed");
   expect(notes().at(-1)).toEndWith("for the second time in 24h — it counts as the node's failure");
  });
 }

 test("a retry that failed a test on a host busy only at its end: the host's for kill-or-busy-end, the branch's for kill", async () => {
  const blamed = setUp([RED], { loads: QUIET_THEN_BUSY });
  expect(await testVerdict(blamed.bench, workerPass())).toEqual({
   kind: "host-busy",
   host: { load: 14, cores: 10, startedAt: { load: 2, cores: 10 } },
   reason: "waiting for a quiet host: load 14.0 on 10 cores — the supervisor's tests (bun test) after the build pass failed, and the retry started on a quiet host (load 2.0 on 10 cores), failed, and the host read busy as it ended (failing: shared); a resume is queued for when the host is quiet, with no worker session meanwhile",
  });
  expect(blamed.notes().at(-1)).toBe("host-busy-end: the test retry (bun test) failed: it started on a quiet host (load 2.0 on 10 cores) and ended on a busy one (load 14.0 on 10 cores) — it parks for a quiet host once; a second time in 24h counts");
  const spared = setUp([RED], { loads: QUIET_THEN_BUSY });
  expect((await testVerdict(spared.bench, adoption())).kind).toBe("failed");
  expect(spared.notes()).toHaveLength(1);
 });
});

describe("the test backend", () => {
 test("a remote verdict stands alone: no wait, no local run, no retry, no base run", async () => {
  for (const question of [workerPass, adoption]) {
   for (const result of [GREEN, RED]) {
    const { bench, runs, waits } = setUp([GREEN], { loads: [14], backend: { kind: "remote", run: async () => ({ stdout: "", stderr: "", ...result }) } });
    expect(await testVerdict(bench, question())).toMatchObject(result === GREEN ? { kind: "passed", worktreeIsStale: false } : { kind: "failed", tests: result });
    expect([runs, waits()]).toEqual([[], []]);
   }
  }
 });

 test("only a shadow backend sees the retry too", async () => {
  for (const [kind, seen] of [["shadow", 2], ["local", 1]] as const) {
   let calls = 0;
   const { bench } = setUp([RED, GREEN], { loads: [2, 14, 2], backend: { kind, run: (_sha, local) => {
    calls++;
    return local();
   } } });
   expect((await testVerdict(bench, workerPass())).kind).toBe("passed");
   expect(calls).toBe(seen);
  }
 });
});

describe("the receipt", () => {
 test("says which runs were waived, and passed only when none was", () => {
  const health = new Map<string, string>();
  const journal = { getHealth: (k: string) => health.get(k) ?? null, setHealth: (k: string, v: string) => { health.set(k, v); } } as Parameters<typeof recordWaivedTests>[0];
  const receipt = () => testsReceipt(journal, "acme/widgets", "1", "bun test && bunx tsc --noEmit");
  expect(receipt()).toBe("`bun test && bunx tsc --noEmit` passed in the supervisor before every push.");
  recordWaivedTests(journal, "acme/widgets", "1", { head: "a".repeat(40), base: "b".repeat(40), names: ["test/a.test.ts: grp > `x`"], rest: "bunx tsc --noEmit" });
  expect(testsReceipt(journal, "acme/widgets", "2", "bun test")).toBe("`bun test` passed in the supervisor before every push.");
  expect(receipt()).toBe("`bun test && bunx tsc --noEmit` ran in the supervisor before every push. It passed every time but these, whose failures were not gating: at `aaaaaaaa` it failed only on tests its merge base `bbbbbbbb` fails too (`test/a.test.ts: grp > 'x'`); the other steps, `bunx tsc --noEmit`, passed on their own.");
 });
});

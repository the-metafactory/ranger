import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { bunTestChain, coverageInPlay, failedTests, failuresAllNamed, failuresNotAtBase, mostFailing, packageTestScript, testIdentity, testsNotAtBase, type FailedTest } from "./bun-failures.ts";
import { exitText, tail, type RunResult } from "./exec.ts";
import { headSha, safeGit } from "./git-ops.ts";
import { awaitQuietHost, busyHostNow, describeLoad, isQuiet, type BusyReading, type HostGate, type HostLoadReading } from "./host-load.ts";
import type { EventKind, Journal } from "./journal.ts";
import { hostLoadOutcome, testsFailedOutcome } from "./outcomes.ts";

export interface TestBench {
 repo: string;
 nodeId: string;
 journal: Pick<Journal, "recordEvent" | "countEventsSince">;
 canonical: string;
 worktree: string;
 branch: string;
 base: string;
 install?: { command: string; timeoutMs: number };
 testTimeoutMs: number;
 host: HostGate;
 run: (command: string, cwd: string, opts: { label: string; timeoutMs: number; measureCpu?: boolean }) => Promise<RunResult>;
 backend: { kind: "local" | "shadow" | "remote"; run: (sha: string, local: () => Promise<RunResult>) => Promise<RunResult> };
}

export interface TestQuestion {
 command: string;
 sha: string;
 work: { by: "worker-pass"; pass: string; resumed: boolean } | { by: "earlier-run"; pass: string };
 mergeBase: { baseTip: string | null } | "not-compared";
 hostBlamedFor: "kill" | "kill-or-busy-end";
}

export type TestVerdict =
 | { kind: "passed"; worktreeIsStale: boolean }
 | { kind: "base-red"; waived: WaivedTests; worktreeIsStale: true }
 | { kind: "failed"; tests: RunResult; failing: string[]; detail: string }
 | { kind: "host-busy"; host: BusyReading; reason: string };

export interface WaivedTests {
 head: string;
 base: string;
 names: string[];
 rest: string;
}

const BASE_RERUNS = 2;
const FAILING_NAMES_KEPT = 3;
const RERUNNABLE_FILE = /^[\w@+,%-][\w.@+,%-]*(?:\/[\w@+,%-][\w.@+,%-]*)*$/;
const BUSY_HOST_PARKS = ["host-killed", "host-busy-end"] as const satisfies EventKind[];

type CheckoutPurpose = "retry" | "base" | "steps";
interface CheckoutRun {
 ran: boolean;
 result: RunResult;
}

interface Wording {
 label: string;
 firstRun: string;
 failedRun: string;
 retry: string;
 busyRetry: string;
 parked: string;
 after: string;
}

export async function testVerdict(bench: TestBench, question: TestQuestion): Promise<TestVerdict> {
 const { command, sha, work } = question;
 const wording = wordingFor(question);
 const inWorktree = work.by === "worker-pass";
 const local = bench.backend.kind !== "remote";
 if (local) await awaitQuietHost(bench.host, wording.firstRun);
 const label = `${wording.label}: supervisor tests`;
 const first = await bench.backend.run(sha, inWorktree
  ? () => runTests(bench, command, bench.worktree, label)
  : async () => (await runInFreshCheckout(bench, command, sha, label, "retry")).result);
 if (first.code === 0) return { kind: "passed", worktreeIsStale: local && !inWorktree };
 const failed = (tests: RunResult): TestVerdict => {
  const failing = firstFailing(tests);
  return { kind: "failed", tests, failing, detail: testsFailedOutcome({ command, after: wording.after, exit: exitText(tests, bench.testTimeoutMs), names: failing, tail: tail(tests, true) }) };
 };
 if (!local) return failed(first);
 if (inWorktree && (await headSha(bench.worktree)) !== sha) {
  note(bench, `tests (${command}) failed and moved HEAD — not retried`);
  return failed(first);
 }
 const retry = await retryWithoutVerdict(bench, question, wording, first);
 if (retry === null) return await baseRed(bench, question, wording, first) ?? failed(first);
 if (!retry.ran) return failed(retry.result);
 let tests = retry.result;
 if (tests.code === 0 && inWorktree && (await headSha(bench.worktree)) !== sha) {
  tests = { ...tests, code: 1, stderr: `the retry passed at ${sha.slice(0, 8)}, but the worktree moved off it meanwhile\n${tests.stderr}` };
 }
 if (tests.code === 0) {
  if (inWorktree) note(bench, `tests (${command}) passed on the retry in a fresh checkout`);
  return { kind: "passed", worktreeIsStale: true };
 }
 const host = isQuiet(retry.started, bench.host.busyLoad) ? hostToBlame(bench, question, wording, tests, retry.started) : retry.started;
 if (host !== null) {
  return { kind: "host-busy", host, reason: hostLoadOutcome({ ...host, what: wording.parked, names: firstFailing(tests), busyLoad: bench.host.busyLoad }) };
 }
 return await baseRed(bench, question, wording, tests) ?? failed(tests);
}

function wordingFor({ command, work }: TestQuestion): Wording {
 return work.by === "worker-pass"
  ? {
   label: work.pass,
   firstRun: "the supervisor test run",
   failedRun: `tests (${command})`,
   retry: "the test retry",
   busyRetry: `the test retry (${command})`,
   parked: `the supervisor's tests (${command}) after the ${work.pass}`,
   after: work.resumed ? "on the resumed worktree" : "after the worker",
  }
  : {
   label: `adopted ${work.pass}`,
   firstRun: "the adoption test run",
   failedRun: "adoption tests",
   retry: "the adoption test retry",
   busyRetry: "the adoption test retry",
   parked: `the adoption tests (${command}) on the ${work.pass} a previous run committed`,
   after: "on the work a previous run committed",
  };
}

const note = (bench: TestBench, detail: string): void => {
 bench.journal.recordEvent("reviewed", { nodeId: bench.nodeId, repo: bench.repo, detail });
};

const allFailing = (tests: RunResult): string[] => [...new Set(failedTests(tests).map((t) => t.name))];
const firstFailing = (tests: RunResult): string[] => allFailing(tests).slice(0, FAILING_NAMES_KEPT);
const endedBySignal = (code: number): boolean => code > 128;
const firstLine = (result: RunResult): string => result.stderr.trim().split("\n")[0];

function runTests(bench: TestBench, command: string, cwd: string, label: string): Promise<RunResult> {
 return bench.run(command, cwd, { label, timeoutMs: bench.testTimeoutMs, measureCpu: true });
}

async function retryWithoutVerdict(bench: TestBench, { command, sha }: TestQuestion, wording: Wording, failed: RunResult): Promise<(CheckoutRun & { started: HostLoadReading }) | null> {
 const host = busyHostNow(bench.host);
 if (host === null && failed.timedOut !== true) return null;
 const once = `retrying once, in a fresh checkout of ${sha.slice(0, 8)}`;
 note(bench, host === null
  ? `${wording.failedRun} ${exitText(failed, bench.testTimeoutMs)} on a quiet host — ${once}`
  : `${wording.failedRun} failed on a busy host (${describeLoad(host, bench.host.busyLoad)}) — ${once}, when it quiets`);
 const started = await awaitQuietHost(bench.host, wording.retry);
 let ran = false;
 const local = async () => {
  const fresh = await runInFreshCheckout(bench, command, sha, `${wording.label}: supervisor test retry`, "retry");
  ran = fresh.ran;
  return fresh.result;
 };
 const result = bench.backend.kind === "shadow" ? await bench.backend.run(sha, local) : await local();
 return { ran, result, started };
}

function hostToBlame(bench: TestBench, question: TestQuestion, wording: Wording, tests: RunResult, started: HostLoadReading): BusyReading | null {
 const killed = tests.code === -1 && allFailing(tests).length === 0;
 if (!killed && question.hostBlamedFor === "kill") return null;
 const host = busyHostNow(bench.host);
 if (host === null) return null;
 const now = describeLoad(host, bench.host.busyLoad);
 if (killed) {
  return parksOnceADay(bench, "host-killed", `${wording.busyRetry} was killed with no failing test while the host was busy (${now})`) ? { ...host, killed: true } : null;
 }
 return parksOnceADay(bench, "host-busy-end", `${wording.busyRetry} failed: it started on a quiet host (${describeLoad(started)}) and ended on a busy one (${now})`) ? { ...host, startedAt: started } : null;
}

function parksOnceADay(bench: TestBench, kind: (typeof BUSY_HOST_PARKS)[number], detail: string): boolean {
 const { nodeId, repo, journal } = bench;
 const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
 const again = BUSY_HOST_PARKS.some((parked) => journal.countEventsSince(parked, repo, nodeId, since) > 0);
 journal.recordEvent(again ? "reviewed" : kind, {
  nodeId,
  repo,
  detail: again
   ? `${detail} for the second time in 24h — it counts as the node's failure`
   : `${detail} — it parks for a quiet host once; a second time in 24h counts`,
 });
 return !again;
}

async function baseRed(bench: TestBench, question: TestQuestion, wording: Wording, tests: RunResult): Promise<TestVerdict | null> {
 const { command, sha, mergeBase } = question;
 if (mergeBase === "not-compared") return null;
 const waived = await redAtMergeBase(bench, { command, sha, label: wording.label, baseTip: mergeBase.baseTip }, tests);
 if (waived === null) return null;
 if ((await headSha(bench.worktree)) !== sha) {
  note(bench, `tests (${command}): the worktree moved off ${sha.slice(0, 8)} during the merge-base test run — the failures gate`);
  return null;
 }
 return { kind: "base-red", waived, worktreeIsStale: true };
}

async function redAtMergeBase(bench: TestBench, run: { command: string; sha: string; label: string; baseTip: string | null }, tests: RunResult): Promise<WaivedTests | null> {
 const { command, sha: head, label, baseTip } = run;
 const failed = failedTests(tests);
 if (tests.code <= 0 || endedBySignal(tests.code) || failed.length === 0) return null;
 const gates = (detail: string): null => {
  note(bench, detail);
  return null;
 };
 const chain = bunTestChain(command, () => packageTestScript(bench.worktree));
 if (chain === null) {
  return gates(`tests (${command}) failed; the merge-base check did not run: the command is not plain steps joined by && with one \`bun test\` step, so a failure beside the tests could not be told apart — the failures gate`);
 }
 if (!failuresAllNamed(tests)) {
  return gates(`tests (${command}) failed with failures no (fail) line names (an error outside a test, a TypeScript diagnostic, or a count the names do not cover); the merge-base check did not run — the failures gate`);
 }
 if (coverageInPlay(command, tests) || coverageInPlay(chain.bun, tests)) {
  return gates(`tests (${command}) failed with coverage reported, and a missed coverage threshold names no test; the merge-base check did not run — the failures gate`);
 }
 if (baseTip === null) {
  return gates(`tests (${command}) failed; the merge-base check did not run: origin/${bench.base} did not resolve before the worker ran — the failures gate`);
 }
 const merged = await mergeBaseInFreshClone(bench, head, baseTip);
 if ("why" in merged) return gates(`tests (${command}) failed; the merge-base check did not run: ${merged.why} — the failures gate`);
 const { sha } = merged;
 await awaitQuietHost(bench.host, "the merge-base test run");
 const base = await runInFreshCheckout(bench, chain.bun, sha, `${label}: merge base ${sha.slice(0, 8)}`, "base");
 if (!base.ran) return gates(`tests (${command}) failed; the merge-base check at ${sha} did not run: ${firstLine(base.result)} — the failures gate`);
 if (endedBySignal(base.result.code)) {
  return gates(`tests (${command}) at the merge base ${sha} were ended by a signal (exit ${base.result.code}) — not a base result, the failures gate`);
 }
 const atBase = base.result.code > 0
  ? await rerunsAtBase(bench, { command, bun: chain.bun, sha, label }, failed, failedTests(base.result))
  : { red: [], reruns: 0 };
 const unshared = failuresNotAtBase(failed, atBase.red);
 if (unshared.length > 0) {
  const how = base.result.code === 0 ? "passes" : `fails another set (exit ${base.result.code})`;
  return gates(`tests (${command}) at the merge base ${sha} ${how} — not red there, they gate: ${unshared.join("; ")}`);
 }
 if (base.result.code !== tests.code) {
  return gates(`tests (${command}) at the merge base ${sha} exit ${base.result.code}, the branch run exited ${tests.code} — not the same failure, they gate`);
 }
 if (chain.rest !== "") {
  const steps = await runInFreshCheckout(bench, chain.rest, head, `${label}: the other test steps`, "steps");
  const shared = `tests (${command}) are red at the merge base ${sha} too, but the other steps (${chain.rest})`;
  if (!steps.ran) return gates(`${shared} did not run on their own at ${head.slice(0, 8)}: ${firstLine(steps.result)} — the failures gate`);
  if (steps.result.code !== 0) return gates(`${shared} exit ${steps.result.code} on their own at ${head.slice(0, 8)} — they gate: ${tail(steps.result)}`);
 }
 const names = [...new Set(failed.map(testIdentity))];
 const reran = atBase.reruns === 0 ? "" : ` (counting ${atBase.reruns} rerun(s) of their files there)`;
 const others = chain.rest === "" ? "" : ` (the other steps, ${chain.rest}, pass on their own)`;
 note(bench, `tests (${command}) at the merge base ${sha}, failing the same way${reran}${others}: red on the merge base too, not gating: ${names.join("; ")}`);
 return { head, base: sha, names, rest: chain.rest };
}

async function rerunsAtBase(bench: TestBench, run: { command: string; bun: string; sha: string; label: string }, failed: FailedTest[], first: FailedTest[]): Promise<{ red: FailedTest[]; reruns: number }> {
 const { command, bun, sha, label } = run;
 const runs = [first];
 let reruns = 0;
 for (let n = 1; n <= BASE_RERUNS; n++) {
  const missing = testsNotAtBase(failed, mostFailing(runs));
  if (missing.length === 0) break;
  const unnamed = missing.filter((t) => !RERUNNABLE_FILE.test(t.file));
  if (unnamed.length > 0) {
   note(bench, `tests (${command}) at the merge base ${sha} fail another set; no rerun there: ${unnamed.map(testIdentity).join("; ")} name(s) no test file a rerun can select`);
   break;
  }
  const files = `${bun} ${[...new Set(missing.map((t) => `./${t.file}`))].join(" ")}`;
  const what = `tests (${command}) rerun ${n} of ${BASE_RERUNS} at the merge base ${sha} (${files})`;
  await awaitQuietHost(bench.host, `merge-base rerun ${n}`);
  const rerun = await runInFreshCheckout(bench, files, sha, `${label}: merge base ${sha.slice(0, 8)} rerun ${n}`, "base");
  if (!rerun.ran) {
   note(bench, `${what} did not run: ${firstLine(rerun.result)} — it counts for nothing`);
   break;
  }
  if (endedBySignal(rerun.result.code)) {
   note(bench, `${what} was ended by a signal (exit ${rerun.result.code}) — it counts for nothing`);
   continue;
  }
  reruns++;
  runs.push(rerun.result.code > 0 ? failedTests(rerun.result) : []);
  const still = failuresNotAtBase(failed, mostFailing(runs));
  note(bench, `${what} exit ${rerun.result.code}: ${still.length === 0 ? "every branch failure is red there now" : `still not red there: ${still.join("; ")}`}`);
 }
 return { red: mostFailing(runs), reruns };
}

type Git = (args: string[], cwd: string, timeoutMs?: number) => Promise<RunResult>;
const git: Git = (args, cwd, timeoutMs = 60_000) => safeGit(["--no-replace-objects", ...args], { cwd, timeoutMs });

async function mergeBaseInFreshClone(bench: TestBench, head: string, baseTip: string): Promise<{ sha: string } | { why: string }> {
 const { canonical, branch, base } = bench;
 const scratch = mkdtempSync(join(tmpdir(), "ranger-merge-base-"));
 const dir = join(scratch, "repo.git");
 const said = (r: RunResult) => r.stderr.trim().split("\n").filter((l) => !/^(?:remote: )?hint:/.test(l)).slice(-1)[0] ?? `exit ${r.code}`;
 try {
  const clone = await git(["clone", "--quiet", "--bare", "--no-local", "--no-tags", "--single-branch", "--branch", branch, canonical, dir], scratch, 300_000);
  if (clone.code !== 0) return { why: `could not clone to compute the merge base (${said(clone)})` };
  const fetch = await git(["fetch", "--quiet", "--no-tags", canonical, head, baseTip], dir, 300_000);
  if (fetch.code !== 0) return { why: `could not fetch ${head.slice(0, 8)} and origin/${base} at ${baseTip.slice(0, 8)} to compute the merge base (${said(fetch)})` };
  const shallow = await git(["rev-parse", "--is-shallow-repository"], dir, 10_000);
  if (shallow.stdout.trim() !== "false") return { why: "the clone to compute the merge base is shallow" };
  const merged = await git(["merge-base", head, baseTip], dir, 30_000);
  const sha = merged.stdout.trim();
  if (merged.code !== 0 || !/^[0-9a-f]{40}$/.test(sha)) {
   return { why: `no merge base with origin/${base} at ${baseTip.slice(0, 8)} (${merged.stderr.trim() || `exit ${merged.code}`})` };
  }
  return { sha };
 } finally {
  await rm(scratch, { recursive: true, force: true });
 }
}

async function runInFreshCheckout(bench: TestBench, command: string, sha: string, label: string, purpose: CheckoutPurpose): Promise<CheckoutRun> {
 const scratch = mkdtempSync(join(tmpdir(), `ranger-test-${purpose}-`));
 const dir = join(scratch, basename(bench.canonical));
 const forRun = { retry: "for the retry", base: "for the merge-base run", steps: "for the other test steps" }[purpose];
 try {
  const refused = await checkOutFresh(bench, sha, scratch, dir, forRun);
  if (refused !== null) return { ran: false, result: { code: 1, stdout: "", stderr: refused } };
  if (bench.install !== undefined) {
   const install = await bench.run(bench.install.command, dir, { label: `${label}: install in a fresh checkout`, timeoutMs: bench.install.timeoutMs });
   if (install.code !== 0) return { ran: false, result: { ...install, stderr: `install ${forRun} failed\n${install.stderr}` } };
  }
  const tests = await runTests(bench, command, dir, `${label}: tests in a fresh checkout`);
  if (!(await changedCheckout(dir, sha))) return { ran: true, result: tests };
  const outcome = { retry: "the retry certifies nothing that gets pushed", base: "its result is not the base's", steps: "the steps certify nothing" }[purpose];
  return {
   ran: false,
   result: {
    ...tests,
    code: tests.code === 0 ? 1 : tests.code,
    stderr: `install or the tests changed ${sha.slice(0, 8)}'s tracked content or HEAD in the ${purpose} checkout — ${outcome}\n${tests.stderr}`,
   },
  };
 } finally {
  await rm(scratch, { recursive: true, force: true });
 }
}

async function checkOutFresh(bench: TestBench, sha: string, scratch: string, dir: string, forRun: string): Promise<string | null> {
 const { canonical, branch, base } = bench;
 const clone = await git(["clone", "--quiet", "--no-checkout", "--no-tags", "--single-branch", "--branch", branch, canonical, dir], scratch, 300_000);
 if (clone.code !== 0) return `could not clone ${forRun}: ${clone.stderr.trim()}`;
 const originUrl = await git(["remote", "get-url", "origin"], canonical, 10_000);
 if (originUrl.code === 0 && originUrl.stdout.trim() !== "") {
  const set = await git(["remote", "set-url", "origin", originUrl.stdout.trim()], dir, 10_000);
  if (set.code !== 0) return `could not set origin ${forRun}: ${set.stderr.trim()}`;
 }
 const baseRef = `refs/remotes/origin/${base}`;
 const baseTip = await git(["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], canonical, 10_000);
 const tip = baseTip.stdout.trim();
 if (baseTip.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tip)) {
  return `the canonical checkout has no ${baseRef} (origin/${base}) to give the checkout ${forRun}: fetch the base there first`;
 }
 const fetched = await git(["fetch", "--quiet", "--no-tags", canonical, `+${tip}:${baseRef}`], dir, 300_000);
 const copied = await git(["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], dir, 10_000);
 if (fetched.code !== 0 || copied.stdout.trim() !== tip) {
  return `could not copy ${baseRef} at ${tip.slice(0, 8)} into the checkout ${forRun}: ${fetched.stderr.trim() || copied.stderr.trim() || "the ref did not resolve"}`;
 }
 const checkout = await git(["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", sha], dir, 120_000);
 if (checkout.code === 0) return null;
 return `could not check out ${sha.slice(0, 8)} ${forRun}: ${checkout.timedOut === true ? "timed out after 120 s" : checkout.stderr.trim()}`;
}

async function changedCheckout(dir: string, sha: string): Promise<boolean> {
 const now = await git(["rev-parse", "HEAD"], dir, 10_000);
 const tracked = await git(["status", "--porcelain", "--untracked-files=no"], dir);
 const flags = await git(["ls-files", "-v"], dir);
 return now.stdout.trim() !== sha ||
  tracked.code !== 0 ||
  tracked.stdout.trim() !== "" ||
  flags.code !== 0 ||
  flags.stdout.split("\n").some((l) => l.length > 0 && !l.startsWith("H "));
}

function waivedTestsKey(repo: string, nodeId: string): string {
 return `tests-base-red.${repo}.${nodeId}`;
}

function waivedTests(journal: Pick<Journal, "getHealth">, repo: string, nodeId: string): WaivedTests[] {
 try {
  const v = JSON.parse(journal.getHealth(waivedTestsKey(repo, nodeId)) ?? "[]") as unknown;
  return Array.isArray(v) ? v as WaivedTests[] : [];
 } catch {
  return [];
 }
}

export function recordWaivedTests(journal: Pick<Journal, "getHealth" | "setHealth">, repo: string, nodeId: string, waived: WaivedTests): void {
 journal.setHealth(waivedTestsKey(repo, nodeId), JSON.stringify([...waivedTests(journal, repo, nodeId), waived]));
}

export function testsReceipt(journal: Pick<Journal, "getHealth">, repo: string, nodeId: string, command: string | undefined): string {
 const waived = waivedTests(journal, repo, nodeId);
 const ran = `\`${String(command)}\``;
 if (waived.length === 0) return `${ran} passed in the supervisor before every push.`;
 const code = (s: string) => `\`${s.replaceAll("`", "'")}\``;
 const runs = waived.map((w) => {
  const names = w.names.slice(0, 10).map(code).join(", ") + (w.names.length > 10 ? ` and ${w.names.length - 10} more` : "");
  const rest = w.rest === "" ? "" : `; the other steps, ${code(w.rest)}, passed on their own`;
  return `at \`${w.head.slice(0, 8)}\` it failed only on tests its merge base \`${w.base.slice(0, 8)}\` fails too (${names})${rest}`;
 });
 return `${ran} ran in the supervisor before every push. It passed every time but these, whose failures were not gating: ${runs.join("; ")}.`;
}

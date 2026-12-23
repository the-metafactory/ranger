import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "./exec.ts";

export interface FailedTest {
 file: string;
 name: string;
 cause: string;
}

const RECAP = /^\d+ tests? failed:$/;

function failingCause(line: string): string {
 return line
  .trim()
  .replace(/(?:\/[^\s'"`():,]+)+/g, "<path>")
  .replace(/\d+/g, "N");
}

export function failedTests(result: RunResult): FailedTest[] {
 const tests: FailedTest[] = [];
 for (const stream of [result.stdout, result.stderr]) {
  let file = "";
  let cause = "";
  let last: FailedTest | null = null;
  for (const line of stream.split("\n")) {
   if (RECAP.test(line)) break;
   const header = /^(\S[^:]*\.[cm]?[jt]sx?):$/.exec(line);
   const m = /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/.exec(line);
   if (m) {
    last = { file, name: m[1].trim(), cause };
    tests.push(last);
   } else if (last !== null && /^\s+\^ this test timed out/.test(line)) {
    last.cause = [last.cause, failingCause(line.replace(/^\s+\^\s*/, ""))].filter((c) => c !== "").join(" / ");
    continue;
   } else if (/^(?:error|[A-Z]\w*Error)(?:: |$)/.test(line)) {
    cause = failingCause(line);
   }
   if (header || m || /^\((?:pass|skip|todo)\) /.test(line)) {
    if (header) file = header[1];
    cause = "";
    if (!m) last = null;
   }
  }
 }
 return tests;
}

export function testIdentity(t: FailedTest): string {
 return t.file === "" ? t.name : `${t.file}: ${t.name}`;
}

export function failuresAllNamed(result: RunResult): boolean {
 const out = `${result.stdout}\n${result.stderr}`;
 const lines = failedTests(result).length;
 const counted = [...out.matchAll(/^\s*(\d+) fail$/gm)];
 const errors = [...out.matchAll(/^\s*(\d+) errors?$/gm)].reduce((n, m) => n + Number(m[1]), 0);
 return (
  counted.length > 0 &&
  counted.reduce((n, m) => n + Number(m[1]), 0) === lines &&
  errors === 0 &&
  !/^# Unhandled error/m.test(out) &&
  !/\berror TS\d+:/m.test(out)
 );
}

export function failuresNotAtBase(branch: FailedTest[], base: FailedTest[]): string[] {
 const said = (cause: string) => (cause === "" ? "no error line" : `"${cause}"`);
 const there = failureCounts(base);
 return [...failureCounts(branch)].flatMap(([k, n]) => {
  const at = there.get(k) ?? 0;
  if (n <= at) return [];
  const [id, cause] = k.split("\u0000");
  const otherwise = [...new Set(base.filter((t) => testIdentity(t) === id && t.cause !== cause).map((t) => said(t.cause)))];
  if (at === 0 && otherwise.length > 0) return [`${id} (fails with ${said(cause)} on the branch, ${otherwise.join(" / ")} at the base)`];
  return [n === 1 && at === 0 ? id : `${id} (${n} on the branch, ${at} at the base)`];
 });
}

function failureKey(t: FailedTest): string {
 return `${testIdentity(t)}\u0000${t.cause}`;
}

function failureCounts(tests: FailedTest[]): Map<string, number> {
 const n = new Map<string, number>();
 for (const t of tests) n.set(failureKey(t), (n.get(failureKey(t)) ?? 0) + 1);
 return n;
}

export function testsNotAtBase(branch: FailedTest[], base: FailedTest[]): FailedTest[] {
 const here = failureCounts(branch);
 const there = failureCounts(base);
 const seen = new Set<string>();
 return branch.filter((t) => {
  const k = failureKey(t);
  if (seen.has(k)) return false;
  seen.add(k);
  return (here.get(k) ?? 0) > (there.get(k) ?? 0);
 });
}

export function mostFailing(runs: FailedTest[][]): FailedTest[] {
 const most = new Map<string, FailedTest[]>();
 for (const run of runs) {
  const byKey = new Map<string, FailedTest[]>();
  for (const t of run) byKey.set(failureKey(t), [...(byKey.get(failureKey(t)) ?? []), t]);
  for (const [k, tests] of byKey) if (tests.length > (most.get(k)?.length ?? 0)) most.set(k, tests);
 }
 return [...most.values()].flat();
}

export function coverageInPlay(testCommand: string, result: RunResult): boolean {
 return /(?:^|\s)--coverage(?:[\s=]|$)/.test(testCommand) || /^\s*File\s+\|\s+% (?:Funcs|Lines)/m.test(`${result.stdout}\n${result.stderr}`);
}

const PLAIN_STEP = /^[\w./@:=+,%-]+(?: +[\w./@:=+,%-]+)*$/;

const plainBunTest = (step: string): boolean => PLAIN_STEP.test(step) && /^bun test(?: |$)/.test(step);

const PACKAGE_TEST_STEPS = new Set(["bun run test", "npm test", "npm run test"]);

export function packageTestScript(cwd: string): unknown {
 const pkg: unknown = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
 if (typeof pkg !== "object" || pkg === null || !("scripts" in pkg)) return undefined;
 const scripts = pkg.scripts;
 if (typeof scripts !== "object" || scripts === null || "pretest" in scripts || "posttest" in scripts) return undefined;
 return "test" in scripts ? scripts.test : undefined;
}

export function bunTestChain(command: string, readTestScript?: () => unknown): { bun: string; rest: string } | null {
 const steps = command.split("&&").map((s) => s.trim());
 if (!steps.every((s) => PLAIN_STEP.test(s))) return null;
 for (let i = 0; i < steps.length; i++) {
  if (!PACKAGE_TEST_STEPS.has(steps[i])) continue;
  try {
   const script = readTestScript?.();
   if (typeof script !== "string" || !plainBunTest(script.trim())) return null;
   steps[i] = script.trim();
  } catch {
   return null;
  }
 }
 const bun = steps.filter(plainBunTest);
 if (bun.length !== 1) return null;
 return { bun: bun[0], rest: steps.filter((s) => s !== bun[0]).join(" && ") };
}

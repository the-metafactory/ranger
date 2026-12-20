import { describe, expect, test } from "bun:test";
import { awaitSettledCi, describeSettle } from "../src/ci-settle.ts";
import type { CiVerdict } from "../src/forge.ts";

const pending: CiVerdict = { state: "pending", reason: "2 check run(s) still running" };
const noRuns: CiVerdict = { state: "pending", reason: "no check runs on the head yet", noRuns: true };
const red: CiVerdict = { state: "red", reason: "CI failed: mutation-changed=failure" };

function clock() {
 let t = 0;
 return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

function reads(...verdicts: CiVerdict[]) {
 let n = 0;
 return { read: async () => verdicts[Math.min(n++, verdicts.length - 1)], count: () => n };
}

describe("awaitSettledCi", () => {
 test("a settled verdict on the first read returns at once", async () => {
  const c = clock();
  const r = reads(red);
  expect(await awaitSettledCi(r.read, { ...c })).toEqual({ ci: red, waitedMs: 0, polls: 0, settled: true });
  expect(r.count()).toBe(1);
 });

 test("pending CI is re-read until it settles", async () => {
  const c = clock();
  const r = reads(pending, pending, red);
  const out = await awaitSettledCi(r.read, { ...c, pollMs: 30_000 });
  expect(out).toEqual({ ci: red, waitedMs: 60_000, polls: 2, settled: true });
 });

 test("CI still pending at the deadline is returned unsettled", async () => {
  const c = clock();
  const r = reads(pending);
  const out = await awaitSettledCi(r.read, { ...c, settleMs: 100_000, pollMs: 30_000 });
  expect(out).toEqual({ ci: pending, waitedMs: 100_000, polls: 4, settled: false });
 });

 test("a head with no run gets only the short grace", async () => {
  const c = clock();
  const r = reads(noRuns);
  const out = await awaitSettledCi(r.read, { ...c, settleMs: 600_000, noRunsMs: 60_000, pollMs: 30_000 });
  expect(out).toEqual({ ci: noRuns, waitedMs: 60_000, polls: 2, settled: false });
 });

 test("runs that appear during the grace get the full wait", async () => {
  const c = clock();
  const r = reads(noRuns, pending, pending, pending, red);
  const out = await awaitSettledCi(r.read, { ...c, settleMs: 600_000, noRunsMs: 60_000, pollMs: 30_000 });
  expect(out).toEqual({ ci: red, waitedMs: 120_000, polls: 4, settled: true });
 });

 test("a first read that is already settled is not journaled, however long the read took", () => {
  expect(describeSettle("0123456789abcdef", { ci: red, waitedMs: 1_500, polls: 0, settled: true })).toBeNull();
 });

 test("a wait names the head, the verdict and the time", () => {
  expect(describeSettle("0123456789abcdef", { ci: red, waitedMs: 61_400, polls: 2, settled: true }))
   .toBe("CI at 01234567 settled red after 61s, before the probe tier");
  expect(describeSettle("0123456789abcdef", { ci: pending, waitedMs: 1_800_000, polls: 60, settled: false }))
   .toBe("CI at 01234567 still pending after 1800s (2 check run(s) still running): the probe tier goes on");
 });
});

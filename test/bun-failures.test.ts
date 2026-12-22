import { describe, expect, test } from "bun:test";
import { bunTestChain, coverageInPlay, failedTests, failuresAllNamed, failuresNotAtBase, mostFailing } from "../src/bun-failures.ts";
import { RECAP_STDERR } from "./fixtures/bun-recap.ts";

describe("bun's failing tests, read from its output", () => {
 test("runs at one merge base merge to each failure's most frequent count, never a sum", () => {
  const a = { file: "test/a.test.ts", name: "flaky", cause: "" };
  const b = { file: "test/b.test.ts", name: "other", cause: "" };
  const merged = mostFailing([[a, b], [a, a], []]);
  expect(merged).toEqual([a, a, b]);
  expect(failuresNotAtBase([a, a, a], merged)).toEqual(["test/a.test.ts: flaky (3 on the branch, 2 at the base)"]);
  expect(failuresNotAtBase([a, b], merged)).toEqual([]);
 });

 test("bun's real output: each (fail) line takes its file's header, repeats kept", () => {
  const stderr = [
   "",
   "test/b.test.ts:",
   "1 | import { test, expect, describe } from \"bun:test\";",
   "2 | describe(\"grp\", () => { test(\"shared\", () => { expect(1).toBe(2); }); });",
   "                                                             ^",
   "error: expect(received).toBe(expected)",
   "",
   "Expected: 2",
   "Received: 1",
   "",
   "      at <anonymous> (/private/tmp/bunfmt.lTCo/test/b.test.ts:2:58)",
   "(fail) grp > shared [2.06ms]",
   "",
   "test/a.test.ts:",
   "1 | import { test, expect, describe } from \"bun:test\";",
   "      at <anonymous> (/private/tmp/bunfmt.lTCo/test/a.test.ts:2:58)",
   "(fail) grp > shared [0.11ms]",
   "",
   " 1 pass",
   " 2 fail",
   " 3 expect() calls",
   "Ran 3 tests across 2 files. [20.00ms]",
  ].join("\n");
  const run = { code: 1, stdout: "bun test v1.3.14 (0d9b296a)\nhello out\n", stderr };
  const tests = failedTests(run);
  expect(tests).toEqual([
   { file: "test/b.test.ts", name: "grp > shared", cause: "error: expect(received).toBe(expected)" },
   { file: "test/a.test.ts", name: "grp > shared", cause: "" },
  ]);
  expect(failuresAllNamed(run)).toBe(true);
  expect(failuresNotAtBase(tests, tests)).toEqual([]);
  expect(failuresNotAtBase(tests, [tests[1]])).toEqual(["test/b.test.ts: grp > shared"]);
  expect(failuresNotAtBase([tests[0], tests[0]], [tests[0]])).toEqual(["test/b.test.ts: grp > shared (2 on the branch, 1 at the base)"]);
 });


 test("bun's recap of the failures is not counted again, and each failure keeps its cause", () => {
  const run = { code: 1, stdout: "bun test v1.3.14 (0d9b296a)\n", stderr: RECAP_STDERR };
  expect(failedTests(run)).toEqual([
   { file: "test/a.test.ts", name: "assert", cause: "error: expect(received).toBe(expected)" },
   { file: "test/b.test.ts", name: "throws", cause: "TypeError: undefined is not an object (evaluating '(void N).foo')" },
   { file: "test/b.test.ts", name: "timeout", cause: "this test timed out after Nms." },
  ]);
  expect(failuresAllNamed(run)).toBe(true);
 });

 test("a failing test with another cause at the base is not the base's", () => {
  const branch = [{ file: "test/a.test.ts", name: "shared", cause: "TypeError: x is not a function" }];
  const base = [{ file: "test/a.test.ts", name: "shared", cause: "error: expect(received).toBe(expected)" }];
  expect(failuresNotAtBase(branch, base)).toEqual(['test/a.test.ts: shared (fails with "TypeError: x is not a function" on the branch, "error: expect(received).toBe(expected)" at the base)']);
  const at = (dir: string, ms: number) => failedTests({ code: 1, stdout: "", stderr: `error: ENOENT reading ${dir}/fixtures/a.json after ${ms}ms\n(fail) shared\n 1 fail\n` });
  expect(failuresNotAtBase(at("/Users/x/.worktrees/node-20", 12), at("/var/folders/T/ranger-test-base-ab12", 31))).toEqual([]);
  const noisy = (error: string) => failedTests({ code: 1, stdout: "", stderr: `test/a.test.ts:\nerror: retrying fetch\n2 | test("shared", () => {\n${error}\n      at <anonymous> (/tmp/a.test.ts:2:5)\n(fail) shared [0.17ms]\n 1 fail\n` });
  expect(noisy("TypeError: x is not a function")[0].cause).toBe("TypeError: x is not a function");
  expect(failuresNotAtBase(noisy("TypeError: x is not a function"), noisy("error: expect(received).toBe(expected)"))).toEqual([
   'test/a.test.ts: shared (fails with "TypeError: x is not a function" on the branch, "error: expect(received).toBe(expected)" at the base)',
  ]);
 });

 test("coverage is in play when bun prints its table or the command asks for it", () => {
  const table = "-----------|---------|---------|-------------------\nFile       | % Funcs | % Lines | Uncovered Line #s\n";
  expect(coverageInPlay("bun test", { code: 1, stdout: "", stderr: table })).toBe(true);
  expect(coverageInPlay("bun test --coverage", { code: 1, stdout: "", stderr: "" })).toBe(true);
  expect(coverageInPlay("bun test", { code: 1, stdout: "", stderr: "(fail) shared\n 1 fail\n" })).toBe(false);
 });

 test("bunTestChain splits plain && chains with one bun test step, and nothing else", () => {
  expect(bunTestChain("bun test")).toEqual({ bun: "bun test", rest: "" });
  expect(bunTestChain("bun test && bunx tsc --noEmit")).toEqual({ bun: "bun test", rest: "bunx tsc --noEmit" });
  expect(bunTestChain("bun run lint && bun test --timeout 20000 && bun run typecheck")).toEqual({ bun: "bun test --timeout 20000", rest: "bun run lint && bun run typecheck" });
  for (const command of ["npm test", "bun run test", "bun test; eslint .", "bun test || true", "bun test | tee log", "bun test && eslint . &", "bun test && echo $(eslint .)", "bun test -t 'a b'", "bun test && bun test", "bun test\neslint .", "bun tester"]) {
   expect(bunTestChain(command)).toBeNull();
  }
 });
});

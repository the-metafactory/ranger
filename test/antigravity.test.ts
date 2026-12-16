import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobSchema, SubstratesSchema, type RangerConfig } from "../src/config.ts";
import type { SubstrateReading } from "../src/journal.ts";
import { sessionCommand } from "../src/launch.ts";
import { sageReview } from "../src/review.ts";
import { nodeWorkerCommandFor, parseAntigravityQuota, workerCommandFor, workerOutputFor } from "../src/substrate.ts";
import { buildSubstrates, describeReadings, reviewSubstrates, selectForBuild, selectForReview } from "../src/substrate-policy.ts";
import type { Journal } from "../src/journal.ts";

const NOW = new Date("2026-12-16T15:00:00Z");
const usage = (fiveHour: object, weekly: object) => ({
 command: { name: "usage", data: { groups: [
  { name: "Gemini Models", buckets: [{ id: "gemini-weekly", ...weekly }, { id: "gemini-5h", ...fiveHour }] },
  { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", remaining_fraction: 0 }, { id: "3p-5h", remaining_fraction: 1 }] },
 ] } },
});
const reading = (substrate: SubstrateReading["substrate"], usedPct: number): SubstrateReading => ({
 substrate, readAt: NOW.toISOString(), fiveHourUsedPct: usedPct, sevenDayUsedPct: usedPct,
 fiveHourResetsAt: null, sevenDayResetsAt: null, resetsAt: null, capped: false, cappedUntil: null,
});
const config = (over: object = {}) => SubstratesSchema.parse(over);
const rangerConfig = (over: object = {}) => ({ substrates: config(over) }) as RangerConfig;

describe("Antigravity quota", () => {
 test("reads the Gemini windows and leaves the Claude and GPT group out", () => {
  expect(parseAntigravityQuota(usage(
   { remaining_fraction: 0.92, reset_time: "2026-12-16T19:20:06Z" },
   { remaining_fraction: 0.66, reset_time: "2026-12-22T21:43:43Z" },
  ), NOW)).toEqual({
   substrate: "antigravity", readAt: NOW, capped: false, cappedUntil: null,
   windows: [
    { kind: "five_hour", usedPct: 8, resetsAt: Date.parse("2026-12-16T19:20:06Z") / 1000 },
    { kind: "seven_day", usedPct: 34, resetsAt: Date.parse("2026-12-22T21:43:43Z") / 1000 },
   ],
  });
 });

 test("a spent window caps until its own reset", () => {
  const read = parseAntigravityQuota(usage(
   { remaining_fraction: 0.5, reset_time: "2026-12-16T19:20:06Z" },
   { remaining_fraction: 0, reset_time: "2026-12-22T21:43:43Z" },
  ), NOW);
  expect(read).toMatchObject({ capped: true, cappedUntil: Date.parse("2026-12-22T21:43:43Z") / 1000 });
 });

 test("a window without a fraction counts as spent, and a missing window fails the read", () => {
  expect(parseAntigravityQuota(usage({}, { remaining_fraction: 1 }), NOW).capped).toBe(true);
  expect(() => parseAntigravityQuota({ command: { data: { groups: [] } } }, NOW)).toThrow("no gemini-5h limit");
 });
});

describe("Antigravity is opt-in", () => {
 const readings = [reading("claude", 60), reading("codex", 60), reading("antigravity", 0)];

 test("by default it neither builds nor reviews, however much quota it has", () => {
  expect(buildSubstrates(config())).toEqual(["claude", "codex", "pi"]);
  expect(reviewSubstrates(config())).toEqual(["claude", "codex"]);
  expect(selectForBuild({ readings, now: NOW, config: config() })).not.toBe("antigravity");
  expect(selectForReview({ readings, now: NOW, config: config() }, "claude")).toBe("codex");
 });

 test("listed, it builds and reviews, but not its own head while another can", () => {
  const listed = config({ builds: ["claude", "antigravity"], reviews: ["claude", "antigravity"] });
  expect(selectForBuild({ readings, now: NOW, config: listed })).toBe("antigravity");
  expect(selectForReview({ readings, now: NOW, config: listed }, "claude")).toBe("antigravity");
  expect(selectForReview({ readings, now: NOW, config: listed }, "antigravity")).toBe("claude");
 });

 test("an unread quota is reported only when it is listed", () => {
  expect(describeReadings([], NOW, config())).not.toContain("antigravity");
  expect(describeReadings([], NOW, config({ builds: ["antigravity"] }))).toContain("antigravity unread");
  expect(describeReadings([], NOW, config({ reviews: ["antigravity"] }))).toContain("antigravity unread");
 });

 test("only Gemini models are accepted, and no Pi reviews", () => {
  expect(() => config({ antigravity: { model: "claude-opus-5-5-high" } })).toThrow("a Gemini model slug");
  expect(() => config({ reviews: ["pi"] })).toThrow();
 });
});

describe("Antigravity worker", () => {
 test("a node worker may commit, but not write the .git paths that run code or redirect git", () => {
  const gitDir = join(mkdtempSync(join(tmpdir(), "ranger-agy-test-")), ".git");
  mkdirSync(join(gitDir, "worktrees", "node-7"), { recursive: true });
  const command = nodeWorkerCommandFor("antigravity", rangerConfig(), gitDir);
  expect(JSON.parse(command[command.indexOf("--settings") + 1])).toEqual({ permissions: {
   allow: ["read_file(.git)", `read_file(${gitDir})`, ...["objects", "refs", "logs", "lfs", "packed-refs", "packed-refs.lock", "packed-refs.new", "worktrees/node-7"].map((path) => `write_file(${gitDir}/${path})`)],
   deny: ["hooks", "config", "config.worktree", "commondir", "modules", "worktrees/node-7/commondir", "worktrees/node-7/config.worktree"]
    .map((path) => `write_file(${gitDir}/${path})`),
  } });
  expect(command).toContain("--sandbox");
  expect(command).not.toContain("--dangerously-skip-permissions");
  expect(command.at(-1)).toBe("-p");
 });

 test("a review hands Sage the configured Gemini model, and refuses to run without one", async () => {
  const sage = join(mkdtempSync(join(tmpdir(), "ranger-agy-test-")), "sage");
  const verdict = { verdict: "approved", summary: "SUMMARY", github_review_id: 0, github_review_url: "", submitted_at: "2026-12-16T15:00:00Z", commit_id: "a".repeat(40), findings: { blockers: 0, majors: 0, nits: 0 }, inline_comments: 0 };
  writeFileSync(sage, `#!/bin/sh\nprintf '\`\`\`json\\n%s\\n\`\`\`\\n' '${JSON.stringify(verdict)}' | sed "s/SUMMARY/$ANTIGRAVITY_MODEL/"\n`, { mode: 0o755 });
  const opts = { command: sage, substrate: "antigravity" as const };
  expect((await sageReview("acme/widgets", 7, "t", { ...opts, antigravityModel: "gemini-4-carbon-high" })).summary).toBe("gemini-4-carbon-high");
  await expect(sageReview("acme/widgets", 7, "t", opts)).rejects.toThrow("needs its Gemini model named");
 });

 test("a job gets no extra grant unless readDirs names one", () => {
  expect(workerCommandFor("antigravity", rangerConfig())).not.toContain("--settings");
  const command = workerCommandFor("antigravity", rangerConfig({ antigravity: { readDirs: ["/opt/skills"] } }));
  expect(JSON.parse(command[command.indexOf("--settings") + 1])).toEqual({ permissions: { allow: ["read_file(/opt/skills)"], deny: [] } });
 });

 const read = (result: object | null, code = 0) => workerOutputFor("antigravity").read(
  { code, stdout: result === null ? "" : JSON.stringify({ event: "result", result }), stderr: "" }, {} as Journal,
 ).result;

 test("a finished run logs its response and what was refused", () => {
  const done = read({ status: "SUCCESS", response: "Committed.", denied_actions: [{ action: "command" }] });
  expect(done).toMatchObject({ code: 0, stdout: "Committed.\nAntigravity refused: command" });
 });

 test.each([
  ["no final result", null],
  ["it ended without a response after a refused read_file", { status: "SUCCESS", response: "\n", denied_actions: [{ action: "read_file" }] }],
  ["print_timeout", { status: "SUCCESS", response: "", finished_reason: "print_timeout" }],
  ["stopped by a hook", { status: "ERROR", response: "", error: "stopped by a hook" }],
 ])("exit 0 with %s is a failed run", (reason, result) => {
  expect(read(result)).toMatchObject({ code: 1, stderr: `Antigravity did not finish: ${reason}`, outcome: { kind: "unknown", operation: "model-protocol" } });
 });

 test("a failed exit keeps its code", () => {
  expect(read({ status: "ERROR", error: "quota" }, 3)).toMatchObject({ code: 3, stderr: "Antigravity did not finish: quota" });
 });

 test("a desk session opens interactively", () => {
  expect(sessionCommand("look at #7", "antigravity")).toBe("agy -i 'look at #7'");
 });

 test("a Studio job or a job on another host is refused", () => {
  const job = { name: "x", skill: "x", lane: "headless", wallClockMin: 5, cwd: "/tmp", substrates: ["antigravity"] };
  expect(JobSchema.safeParse(job).success).toBe(true);
  expect(JobSchema.safeParse({ ...job, host: "mini" }).error?.issues[0]?.message).toBe("a Studio job or a job on another host cannot run on antigravity");
  const studio = { dir: "/tmp", url: "http://localhost:1", localProvider: "p", localEndpoint: "http://localhost:2", dailyRuns: { local: 1, cloud: 1 } };
  expect(JobSchema.safeParse({ ...job, studio }).success).toBe(false);
  expect(JobSchema.safeParse({ ...job, substrates: ["claude"], studio }).success).toBe(true);
 });
});

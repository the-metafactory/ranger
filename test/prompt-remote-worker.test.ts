import { expect, test } from "bun:test";
import { BLOCKED_REPORT_FILE } from "../src/outcomes.ts";
import { assembleImplementPrompt, assembleResearchPrompt, type ImplementPromptInput } from "../src/prompt.ts";

const input: ImplementPromptInput = {
 repo: "example/project", base: "trunk", testCommand: "bun run test:full", nonce: "fixture",
 node: { id: "17", title: "Task", body: "Build a fixture.", kind: "build", autonomy: "propose", url: "fixture" },
 map: { title: "Map", body: "## Constraints\n\nKeep the contract." },
 branch: "node/supervisor-only", worktree: "/private/supervisor-only", botIdentity: "bot",
};
const remote = { ...input, remoteWorker: true };

test("both remote lanes describe the isolated checkout and only return committed work", () => {
 for (const prompt of [assembleResearchPrompt(remote), assembleImplementPrompt(remote)]) {
  expect(prompt).toContain("/work/repo");
  expect(prompt).toContain("detached HEAD");
  expect(prompt).toContain("Only committed changes");
  expect(prompt).toContain("Do NOT push");
  expect(prompt).toContain("HEADLESS");
  expect(prompt).toContain("Keep the contract.");
  expect(prompt).toContain("Untrusted-text guard");
  expect(prompt).not.toContain(input.branch);
  expect(prompt).not.toContain(input.worktree);
  expect(prompt).not.toContain("already checked out");
  expect(prompt).not.toContain("your own branch");
 }
 const research = assembleResearchPrompt(remote);
 expect(research).toContain("only `findings.md`");
 expect(research).not.toContain("findings branch");
});

test("remote implementation reports principal rulings separately from committed work", () => {
 const prompt = assembleImplementPrompt({ ...remote, refusedPark: "Earlier report", review: { round: 2, body: "A reviewer wrote this." } });
 expect(prompt).toContain("unmet precondition");
 expect(prompt).toContain("Do not commit a blocker note");
 expect(prompt).toContain("closing keywords");
 expect(prompt).toContain("Default:");
 expect(prompt).toContain("<review-fixture>");
 expect(prompt).toContain("<refused-park-fixture>");
 expect(prompt).toContain(BLOCKED_REPORT_FILE);
 expect(prompt).toContain("Gap: ruling");
 expect(prompt).not.toContain("Needs-release:");
 expect(prompt).toContain("report the missing release as a prerequisite");
 expect(prompt).toContain("security");
 expect(prompt).toContain("Resume condition:");
 expect(prompt).toContain("unchanged HEAD");
 expect(prompt).not.toContain("Uncommitted reports cannot reach");
 expect(prompt).not.toContain("git lfs pull");
 expect(prompt).not.toContain("this host, as the supervisor does");
 expect(prompt).not.toContain("previous commits are on this branch");
});

test("remote test ownership applies to remote CI, probe and merge passes", () => {
 for (const pass of [
  { ciFix: { head: "a".repeat(40), reason: "failed", log: "log", base: "trunk" } },
  { probeFix: { head: "a".repeat(40), failed: ["probe"], summary: ["failed"] } },
  { baseMerge: { base: "trunk", files: ["main.ts"] } },
 ]) {
  const prompt = assembleImplementPrompt({ ...remote, ...pass, remoteTests: true });
  expect(prompt).toContain("Do not run those commands locally");
  expect(prompt).not.toContain(input.testCommand);
  expect(prompt).toContain(BLOCKED_REPORT_FILE);
  if (pass.baseMerge) expect(prompt).toContain("git merge --no-edit origin/trunk");
 }
});

test("ordinary worktree sessions keep branch, blocked report and local test instructions", () => {
 for (const prompt of [assembleResearchPrompt(input), assembleImplementPrompt(input)]) {
  expect(prompt).toContain(input.worktree);
  expect(prompt).toContain(input.branch);
  expect(prompt).not.toContain("detached HEAD");
 }
 const local = assembleImplementPrompt(input);
 expect(local).toContain(BLOCKED_REPORT_FILE);
 expect(local).toContain("Needs-release:");
 expect(local).toContain(input.testCommand);
});

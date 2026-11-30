import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
 branchRefName,
 closeProbeRefs,
 refreshCloseProbeRefs,
 researchCloseProbeRefusal,
} from "../src/close-probes.ts";
import { gitCredential } from "../src/git-ops.ts";
import { loadConfig } from "../src/config.ts";
import { Journal } from "../src/journal.ts";
import { claimNode } from "../src/walk.ts";
import { createCanonicalRepo, gitIn, pushRemoteOnlyBranch } from "./support.ts";

const CREDENTIAL = gitCredential("acme/widgets", "placeholder");

describe("branchRefName", () => {
 test("names a branch from a ref, a remote ref and a local branch", () => {
  expect(branchRefName("main")).toBe("main");
  expect(branchRefName("origin/main")).toBe("main");
  expect(branchRefName("refs/heads/release/2026")).toBe("release/2026");
  expect(branchRefName("refs/remotes/origin/research/x")).toBe("research/x");
 });

 test("refuses a sha, a tag or another ref namespace", () => {
  expect(branchRefName("a".repeat(40))).toBeNull();
  expect(branchRefName("refs/tags/v1")).toBeNull();
  expect(branchRefName("refs/pull/1/head")).toBeNull();
  expect(branchRefName("")).toBeNull();
 });

 test("refuses a name git would not accept, before it reaches a git command", () => {
  expect(branchRefName("-D")).toBeNull();
  expect(branchRefName("origin/--upload-pack=evil")).toBeNull();
  expect(branchRefName("research/../main")).toBeNull();
  expect(branchRefName("research/x.lock")).toBeNull();
  expect(branchRefName("research/x y")).toBeNull();
  expect(branchRefName("research/@{}")).toBeNull();
  expect(branchRefName(".hidden")).toBeNull();
  expect(branchRefName("research/x")).toBe("research/x");
 });
});

describe("closeProbeRefs", () => {
 test("collects the branch refs the probes read, once each", () => {
  expect(closeProbeRefs([
   { type: "artifact-exists", path: "findings.md", atRef: "main" },
   { type: "git-ref-exists", ref: "refs/heads/release/2026" },
   { type: "git-merged-into", ref: "research/x", into: "main" },
   { type: "command", run: "true" },
  ], "acme/widgets")).toEqual(["main", "release/2026", "research/x"]);
 });

 test("skips a probe that names another repo", () => {
  expect(closeProbeRefs([
   { type: "git-ref-exists", ref: "main", repo: "acme/other" },
   { type: "git-ref-exists", ref: "main", repo: "github:github.com/acme/widgets" },
  ], "acme/widgets")).toEqual(["main"]);
 });

 test("skips a ref git would refuse", () => {
  expect(closeProbeRefs([{ type: "git-ref-exists", ref: "-D" }], "acme/widgets")).toEqual([]);
 });
});

describe("researchCloseProbeRefusal", () => {
 test("refuses a research node's artifact-exists at every form of the base ref", () => {
  for (const atRef of ["main", "origin/main", "refs/heads/main", "refs/remotes/origin/main"]) {
   expect(researchCloseProbeRefusal("research", [
    { type: "artifact-exists", path: "docs/research/x.md", atRef },
   ], "main")).toContain("artifact-exists");
  }
 });

 test("refuses a research node's git-merged-into the base", () => {
  expect(researchCloseProbeRefusal("research", [
   { type: "git-merged-into", ref: "research/x", into: "origin/main" },
  ], "main")).toContain("git-merged-into");
  expect(researchCloseProbeRefusal("research", [
   { type: "git-merged-into", ref: "research/x", into: "research/base" },
  ], "main")).toBeNull();
 });

 test("accepts a research node's artifact-exists at a draft branch", () => {
  expect(researchCloseProbeRefusal("research", [
   { type: "artifact-exists", path: "findings.md", atRef: "research/x" },
  ], "main")).toBeNull();
 });

 test("leaves a build node's artifact-exists at the base alone", () => {
  expect(researchCloseProbeRefusal("build", [
   { type: "artifact-exists", path: "src/x.ts", atRef: "main" },
  ], "main")).toBeNull();
 });
});

describe("refreshCloseProbeRefs", () => {
 test("fetches a base branch the close probes read, so a stale local branch is not used", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-close-probe-"));
  try {
   const { canonical } = await createCanonicalRepo(dir);
   const git = gitIn(canonical);
   const before = await git(["rev-parse", "HEAD"]);
   writeFileSync(join(canonical, "docs-research.md"), "findings\n");
   await git(["add", "-A"]);
   await git(["commit", "-m", "research findings"]);
   await git(["push", "origin", "HEAD:main"]);
   await git(["reset", "--hard", before]);
   await expect(git(["cat-file", "-e", "main:docs-research.md"])).rejects.toThrow();

   await refreshCloseProbeRefs(canonical, [
    { type: "artifact-exists", path: "docs-research.md", atRef: "main" },
   ], "acme/widgets", CREDENTIAL);

   expect(await git(["cat-file", "-e", "main:docs-research.md"])).toBe("");
  } finally {
   rmSync(dir, { recursive: true, force: true });
  }
 }, 30_000);

 test("fetches a branch the close probes read into a local branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-close-probe-branch-"));
  try {
   const { canonical } = await createCanonicalRepo(dir);
   const git = gitIn(canonical);
   await pushRemoteOnlyBranch(canonical, "release/2026");
   await expect(git(["rev-parse", "--verify", "--quiet", "release/2026^{commit}"])).rejects.toThrow();

   await refreshCloseProbeRefs(canonical, [
    { type: "git-ref-exists", ref: "release/2026" },
   ], "acme/widgets", CREDENTIAL);

   expect(await git(["rev-parse", "--verify", "release/2026^{commit}"])).toMatch(/^[0-9a-f]{40}$/);
  } finally {
   rmSync(dir, { recursive: true, force: true });
  }
 }, 30_000);

 test("skips a ref whose base the close already fast-forwarded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-close-probe-skip-"));
  try {
   const { canonical } = await createCanonicalRepo(dir);
   await pushRemoteOnlyBranch(canonical, "release/2026");

   await refreshCloseProbeRefs(canonical, [
    { type: "git-ref-exists", ref: "release/2026" },
   ], "acme/widgets", CREDENTIAL, { skip: ["release/2026"] });

   await expect(gitIn(canonical)(["rev-parse", "--verify", "--quiet", "release/2026^{commit}"])).rejects.toThrow();
  } finally {
   rmSync(dir, { recursive: true, force: true });
  }
 }, 30_000);

 test("keeps a merged head branch the forge auto-deleted, even while a worktree has it checked out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-close-probe-merged-"));
  try {
   const { canonical } = await createCanonicalRepo(dir);
   const git = gitIn(canonical);
   const head = "node/7-merged";
   await git(["branch", head, "main"]);
   await git(["push", "origin", head]);
   await git(["worktree", "add", join(canonical, ".worktrees", "node-7"), head]);
   await git(["push", "origin", "--delete", head]);

   await refreshCloseProbeRefs(canonical, [
    { type: "git-merged-into", ref: head, into: "main" },
   ], "acme/widgets", CREDENTIAL);

   expect(await git(["rev-parse", "--verify", `${head}^{commit}`])).toMatch(/^[0-9a-f]{40}$/);
   expect(await git(["merge-base", "--is-ancestor", head, "main"])).toBe("");
   await expect(git(["rev-parse", "--verify", "--quiet", `refs/ranger/forgotten/${head}^{commit}`])).rejects.toThrow();
  } finally {
   rmSync(dir, { recursive: true, force: true });
  }
 }, 30_000);

 test("forgets a local branch the forge no longer has, so a probe cannot pass on it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-close-probe-gone-"));
  try {
   const { canonical } = await createCanonicalRepo(dir);
   const git = gitIn(canonical);
   const probes = [{ type: "git-ref-exists", ref: "release/2026" }];
   await pushRemoteOnlyBranch(canonical, "release/2026");
   await refreshCloseProbeRefs(canonical, probes, "acme/widgets", CREDENTIAL);
   expect(await git(["rev-parse", "--verify", "release/2026^{commit}"])).toMatch(/^[0-9a-f]{40}$/);

   await git(["push", "origin", "--delete", "release/2026"]);
   await refreshCloseProbeRefs(canonical, probes, "acme/widgets", CREDENTIAL);

   await expect(git(["rev-parse", "--verify", "--quiet", "release/2026^{commit}"])).rejects.toThrow();
   expect(await git(["rev-parse", "--verify", "refs/ranger/forgotten/release/2026^{commit}"])).toMatch(/^[0-9a-f]{40}$/);
  } finally {
   rmSync(dir, { recursive: true, force: true });
  }
 }, 30_000);
});

describe("research close probe claim gate", () => {
 test("refuses a research node whose close probe is artifact-exists at the base", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-close-probe-claim-"));
  try {
   const configPath = join(dir, "ranger.yaml");
   writeFileSync(configPath, [
    "version: 1",
    "maps:",
    "  - repo: acme/widgets",
    "    root: 1",
    "    walk: full",
    "bot:",
    "  identity: ivy-agent",
    "state:",
    `  journalPath: ${join(dir, "journal.sqlite")}`,
   ].join("\n"));
   const { config } = loadConfig(configPath);
   const journal = new Journal(config.state.journalPath);
   try {
    const announced: string[] = [];
    const claimed: string[] = [];
    const outcome = await claimNode({
     config, journal, map: config.maps[0],
     node: { id: "30", title: "Research", kind: "research", probes: [{ type: "artifact-exists", path: "docs/research/x.md", atRef: "main" }] },
     lane: "research", botIdentity: "ivy-agent", token: "unused", cliEntry: "/tmp/ranger/cli.ts", configPath,
     announce: async () => { announced.push("announced"); return { messageId: "msg" }; },
     claim: async () => { claimed.push("claimed"); return { repo: "acme/widgets", node: "30", held: true, assignees: [] }; },
     spawnRunNode: async () => 1,
    });
    expect(outcome).toMatchObject({ claimed: false, error: expect.stringContaining("artifact-exists") });
    expect(announced).toEqual([]);
    expect(claimed).toEqual([]);
    const refused = journal.listEvents("acme/widgets", 50).filter((event) => event.kind === "refused");
    expect(refused).toHaveLength(1);
    expect(refused[0].detail).toContain("artifact-exists");
   } finally {
    journal.close();
   }
  } finally {
   rmSync(dir, { recursive: true, force: true });
  }
 });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { GitSafetyError } from "../src/git-ops.ts";
import { workerRunFor } from "../src/implement.ts";
import { bundlePrerequisites, containerWorkerRun, verifyReturnBundle, type ContainerWorkerTransport } from "../src/remote-test/worker-bundle.ts";

const bot = { name: "ivy-agent", email: "ivy-agent@users.noreply.github.com" };
const upstream = { name: "Upstream Dev", email: "dev@example.org" };
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

const env = (who: { name: string; email: string }) => ({
 PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
 GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email,
});
function git(cwd: string, args: string[], who = bot): string {
 const r = spawnSync("git", args, { cwd, env: env(who), encoding: "utf8" });
 if (r.status !== 0) throw Error(`git ${args.join(" ")}: ${r.stderr}`);
 return r.stdout.trim();
}
function commit(cwd: string, file: string, who = bot): string {
 writeFileSync(join(cwd, file), `${file}\n`);
 git(cwd, ["add", file], who);
 git(cwd, ["commit", "-m", file], who);
 return git(cwd, ["rev-parse", "HEAD"]);
}
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "bundle-test-")); roots.push(d); return d; }

function scene() {
 const root = tmp();
 const worktree = join(root, "wt");
 mkdirSync(worktree);
 git(worktree, ["init", "-q", "-b", "main"]);
 const a = commit(worktree, "a", upstream);
 git(worktree, ["update-ref", "refs/remotes/origin/main", a]);
 git(worktree, ["checkout", "-q", "-b", "node/1-x"]);
 const recorded = commit(worktree, "b");
 return { root, worktree, a, recorded };
}

function container(root: string, sourceBundle: string): string {
 const dir = join(root, "container");
 rmSync(dir, { recursive: true, force: true });
 git(root, ["clone", "-q", sourceBundle, dir]);
 return dir;
}

const bundle = (cwd: string, out: string, range: string) => git(cwd, ["bundle", "create", out, range]);

describe("return bundle verification", () => {
 test("accepts the worker's own commits above the recorded base", async () => {
  const s = scene();
  const src = join(s.root, "src.bundle");
  git(s.worktree, ["bundle", "create", src, "HEAD", "refs/remotes/origin/main"]);
  const c = container(s.root, src);
  const tip = commit(c, "c");
  const out = join(s.root, "out.bundle");
  bundle(c, out, `${s.recorded}..HEAD`);
  expect(await bundlePrerequisites(out)).toEqual([s.recorded]);
  expect((await verifyReturnBundle({ worktree: s.worktree, bundlePath: out, recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot })).tip).toBe(tip);
  expect(git(s.worktree, ["for-each-ref", "refs/ranger"])).toBe("");
 });

 test("accepts a base-merge pass that merges an independently advanced origin/main", async () => {
  const s = scene();
  git(s.worktree, ["checkout", "-q", "main"]);
  const advanced = commit(s.worktree, "up", upstream);
  git(s.worktree, ["update-ref", "refs/remotes/origin/main", advanced]);
  git(s.worktree, ["checkout", "-q", "node/1-x"]);
  const src = join(s.root, "src.bundle");
  git(s.worktree, ["bundle", "create", src, "HEAD", "refs/remotes/origin/main"]);
  const c = container(s.root, src);
  git(c, ["fetch", "-q", "origin", "refs/remotes/origin/main:refs/remotes/origin/main"]);
  git(c, ["merge", "--no-ff", "-m", "merge main", "refs/remotes/origin/main"]);
  const merge = git(c, ["rev-parse", "HEAD"]);
  expect(git(c, ["rev-list", "--parents", "-n", "1", "HEAD"]).split(" ")).toHaveLength(3);
  const out = join(s.root, "out.bundle");
  bundle(c, out, `${s.recorded}..HEAD`);
  expect((await verifyReturnBundle({ worktree: s.worktree, bundlePath: out, recordedBase: s.recorded, fetchedBaseTip: advanced, author: bot })).tip).toBe(merge);
 });

 test("refuses an upstream-authored commit that the fetched tip does not reach", async () => {
  const s = scene();
  const src = join(s.root, "src.bundle");
  git(s.worktree, ["bundle", "create", src, "HEAD", "refs/remotes/origin/main"]);
  const c = container(s.root, src);
  commit(c, "smuggled", upstream);
  const out = join(s.root, "out.bundle");
  bundle(c, out, `${s.recorded}..HEAD`);
  await expect(verifyReturnBundle({ worktree: s.worktree, bundlePath: out, recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot })).rejects.toMatchObject({ code: "author" });
 });

 test("refuses a bundle whose committer differs from the machine identity", async () => {
  const s = scene();
  const src = join(s.root, "src.bundle");
  git(s.worktree, ["bundle", "create", src, "HEAD"]);
  const c = container(s.root, src);
  writeFileSync(join(c, "z"), "z");
  git(c, ["add", "z"]);
  spawnSync("git", ["commit", "-m", "z"], { cwd: c, env: { ...env(bot), GIT_COMMITTER_NAME: "other" } });
  const out = join(s.root, "out.bundle");
  bundle(c, out, `${s.recorded}..HEAD`);
  await expect(verifyReturnBundle({ worktree: s.worktree, bundlePath: out, recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot })).rejects.toMatchObject({ code: "author" });
 });

 test("refuses a prerequisite the supervisor does not know", async () => {
  const s = scene();
  const src = join(s.root, "src.bundle");
  git(s.worktree, ["bundle", "create", src, "HEAD"]);
  const c = container(s.root, src);
  const c1 = commit(c, "c1");
  commit(c, "c2");
  const out = join(s.root, "out.bundle");
  bundle(c, out, `${c1}..HEAD`);
  await expect(verifyReturnBundle({ worktree: s.worktree, bundlePath: out, recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot })).rejects.toMatchObject({ code: "prerequisite" });
 });

 test("refuses a bundle with no prerequisite", async () => {
  const s = scene();
  const out = join(s.root, "full.bundle");
  git(s.worktree, ["bundle", "create", out, "HEAD"]);
  await expect(verifyReturnBundle({ worktree: s.worktree, bundlePath: out, recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot })).rejects.toMatchObject({ code: "prerequisite" });
 });

 test("trusts the supervisor's fetched tip, not a ref carried in the bundle", async () => {
  const s = scene();
  const src = join(s.root, "src.bundle");
  git(s.worktree, ["bundle", "create", src, "HEAD", "refs/remotes/origin/main"]);
  const c = container(s.root, src);
  const other = commit(c, "extra", upstream);
  git(c, ["update-ref", "refs/remotes/origin/main", other]);
  commit(c, "mine");
  const out = join(s.root, "out.bundle");
  git(c, ["bundle", "create", out, `${s.recorded}..HEAD`, "refs/remotes/origin/main"]);
  await expect(verifyReturnBundle({ worktree: s.worktree, bundlePath: out, recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot })).rejects.toMatchObject({ code: "author" });
 });
});

describe("container worker run", () => {
 const transport = (work: (c: string) => void): ContainerWorkerTransport & { saw: string[] } => {
  const saw: string[] = [];
  return {
   saw,
   async run({ sourceBundle, returnBundle }) {
    const root = tmp();
    const c = container(root, sourceBundle);
    saw.push(git(c, ["ls-remote", sourceBundle]));
    work(c);
    git(c, ["bundle", "create", returnBundle, `${git(c, ["rev-parse", "HEAD~1"])}..HEAD`]);
    return { code: 0, stdout: "ok", stderr: "" };
   },
  };
 };

 test("carries the base tip in the source bundle and fast-forwards to the verified tip", async () => {
  const s = scene();
  const t = transport(c => { commit(c, "work"); });
  const run = containerWorkerRun({ worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot, transport: t });
  const result = await run("do it", {});
  expect(result.code).toBe(0);
  expect(t.saw[0]).toContain("refs/remotes/origin/main");
  expect(git(s.worktree, ["rev-parse", "HEAD~1"])).toBe(s.recorded);
 });

 test("a refused bundle fails the pass and leaves the worktree where it was", async () => {
  const s = scene();
  const t = transport(c => { commit(c, "work", upstream); });
  const run = containerWorkerRun({ worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot, transport: t });
  const result = await run("do it", {});
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("return bundle refused");
  expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(s.recorded);
 });
});

describe("worker backend selection", () => {
 const local = async () => ({ code: 0, stdout: "", stderr: "" });
 const base = { config: {} as never, worktree: "/x", commitAuthor: undefined, workerRun: local };
 test("defaults to the local worker", () => {
  expect(workerRunFor({ ...base, map: {} as never }, { recordedBase: "a".repeat(40), fetchedBaseTip: null })).toBe(local);
 });
 test("an opted-in map with no container transport refuses instead of running locally", () => {
  expect(() => workerRunFor({ ...base, map: { workerBackend: { kind: "container" } } as never }, { recordedBase: "a".repeat(40), fetchedBaseTip: null })).toThrow(GitSafetyError);
 });
});

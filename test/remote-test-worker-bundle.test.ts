import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig, type RangerConfig, type RangerMapConfig } from "../src/config.ts";
import { GitSafetyError } from "../src/git-ops.ts";
import { workerRunFor } from "../src/implement.ts";
import { bundlePrerequisites, containerWorkerRun, createSourceBundle, verifyReturnBundle, type ContainerWorkerTransport } from "../src/remote-test/worker-bundle.ts";

const bot = { name: "ivy-agent", email: "ivy-agent@users.noreply.github.com" };
const upstream = { name: "Upstream Dev", email: "dev@example.org" };
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

const env = (who: { name: string; email: string }, overrides: Record<string, string> = {}) => ({
 PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
 GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email,
 ...overrides,
});
function git(cwd: string, args: string[], who = bot, overrides: Record<string, string> = {}): string {
 const r = spawnSync("git", args, { cwd, env: env(who, overrides), encoding: "utf8" });
 if (r.status !== 0) throw Error(`git ${args.join(" ")}: ${r.stderr}`);
 return r.stdout.trim();
}
function commit(cwd: string, file: string, who = bot, overrides: Record<string, string> = {}): string {
 writeFileSync(join(cwd, file), `${file}\n`);
 git(cwd, ["add", file], who);
 git(cwd, ["commit", "-m", file], who, overrides);
 return git(cwd, ["rev-parse", "HEAD"]);
}
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "bundle-test-")); roots.push(d); return d; };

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
  commit(c, "z", bot, { GIT_COMMITTER_NAME: "other" });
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

describe("source bundle cache", () => {
 test("reuses the cached bundle for an unchanged tip and packs a moved tip only once", async () => {
  const s = scene(), cache = join(s.root, "cache");
  const first = join(s.root, "first.bundle"), again = join(s.root, "again.bundle");
  await createSourceBundle({ worktree: s.worktree, base: "main", fetchedBaseTip: s.a, outPath: first, cacheDir: cache });
  const packed = readdirSync(cache).filter(name => name.endsWith(".bundle"));
  expect(packed).toHaveLength(1);
  await createSourceBundle({ worktree: s.worktree, base: "main", fetchedBaseTip: s.a, outPath: again, cacheDir: cache });
  expect(readdirSync(cache).filter(name => name.endsWith(".bundle"))).toEqual(packed);
  const [cached] = packed;
  if (cached === undefined) throw Error("the cache holds no bundle");
  expect(statSync(again).ino).not.toBe(statSync(join(cache, cached)).ino);
  expect(readFileSync(again)).toEqual(readFileSync(join(cache, cached)));
  expect(await bundlePrerequisites(again)).toEqual([]);

  commit(s.worktree, "moved");
  const moved = join(s.root, "moved.bundle");
  await createSourceBundle({ worktree: s.worktree, base: "main", fetchedBaseTip: s.a, outPath: moved, cacheDir: cache });
  expect(readdirSync(cache).filter(name => name.endsWith(".bundle"))).toHaveLength(2);
 });

 test("rebuilds a cached bundle whose bytes no longer match the digest in its name", async () => {
  const s = scene(), cache = join(s.root, "cache");
  await createSourceBundle({ worktree: s.worktree, base: "main", fetchedBaseTip: s.a, outPath: join(s.root, "first.bundle"), cacheDir: cache });
  const [packed] = readdirSync(cache).filter(name => name.endsWith(".bundle"));
  if (packed === undefined) throw Error("the cache holds no bundle");
  writeFileSync(join(cache, packed), "tampered");
  const again = join(s.root, "again.bundle");
  await createSourceBundle({ worktree: s.worktree, base: "main", fetchedBaseTip: s.a, outPath: again, cacheDir: cache });
  expect(readFileSync(again)).not.toEqual(Buffer.from("tampered"));
  git(s.worktree, ["bundle", "verify", again]);
  expect(readdirSync(cache).filter(name => name.endsWith(".bundle"))).toEqual([packed]);
  expect(readFileSync(join(cache, packed))).toEqual(readFileSync(again));
 });

 test("refuses a fetched tip that is not the supervisor's origin ref", async () => {
  const s = scene(), cache = join(s.root, "cache");
  await expect(createSourceBundle({ worktree: s.worktree, base: "main", fetchedBaseTip: "f".repeat(40), outPath: join(s.root, "x.bundle"), cacheDir: cache })).rejects.toThrow(/origin\/main/);
 });
});

describe("container worker run", () => {
 const transport = (work: (c: string) => void, code = 0): ContainerWorkerTransport & { saw: string[] } => {
  const saw: string[] = [];
  return {
   saw,
   async run({ sourceBundle, returnBundle, recordedBase }) {
    const root = tmp();
    const c = container(root, sourceBundle);
    saw.push(git(c, ["ls-remote", sourceBundle]));
    work(c);
    if (code === 0) git(c, ["bundle", "create", returnBundle, `${recordedBase}..HEAD`]);
    return { code, stdout: code === 0 ? "ok" : "failed", stderr: "" };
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

 test("a pass that commits nothing succeeds without a return bundle", async () => {
  const s = scene();
  const t: ContainerWorkerTransport = { async run() { return { code: 0, stdout: "ok", stderr: "", workerHead: s.recorded }; } };
  const run = containerWorkerRun({ worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot, transport: t });
  const result = await run("do it", {});
  expect(result.code).toBe(0);
  expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(s.recorded);
 });

 test("a worker head above the recorded base without a bundle fails the pass", async () => {
  const s = scene();
  const t: ContainerWorkerTransport = { async run() { return { code: 0, stdout: "ok", stderr: "", workerHead: "c".repeat(40) }; } };
  const run = containerWorkerRun({ worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot, transport: t });
  const result = await run("do it", {});
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("no return bundle");
  expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(s.recorded);
 });

 test("a successful transport that writes no return bundle fails the pass", async () => {
  const s = scene();
  const t: ContainerWorkerTransport & { saw: string[] } = { saw: [], async run() { return { code: 0, stdout: "ok", stderr: "" }; } };
  const run = containerWorkerRun({ worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot, transport: t });
  const result = await run("do it", {});
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("no return bundle");
  expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(s.recorded);
 });

 test("a directory in place of the return bundle fails the pass", async () => {
  const s = scene();
  const t: ContainerWorkerTransport & { saw: string[] } = { saw: [], async run({ returnBundle }) { mkdirSync(returnBundle); return { code: 0, stdout: "", stderr: "" }; } };
  const run = containerWorkerRun({ worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot, transport: t });
  const result = await run("do it", {});
  expect(result.code).toBe(1);
  expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(s.recorded);
 });
});

describe("worker backend selection", () => {
 const local = async () => ({ code: 0, stdout: "", stderr: "" });
 function loaded(extra: string): { config: RangerConfig; map: RangerMapConfig } {
  const dir = tmp();
  writeFileSync(join(dir, "ranger.yaml"), `bot:\n  identity: ivy-agent\nmaps:\n  - repo: acme/widgets\n    root: 1\n${extra}`);
  const { config } = loadConfig(join(dir, "ranger.yaml"), {});
  const map = config.maps[0];
  if (map === undefined) throw Error("fixture map is missing");
  return { config, map };
 }
 const pass = { recordedBase: "a".repeat(40), fetchedBaseTip: null };

 test("defaults to the local worker", () => {
  const { config, map } = loaded("");
  expect(map.workerBackend).toBeUndefined();
  expect(workerRunFor({ map, config, worktree: "/x", commitAuthor: undefined, workerRun: local }, pass)).toBe(local);
 });

 test("an opted-in map runs the container transport instead of the local worker", () => {
  const { config, map } = loaded("    workerBackend:\n      kind: container\n      configFile: /private/worker.json\n      stateRoot: /private/state\n");
  expect(map.workerBackend).toEqual({ kind: "container", configFile: "/private/worker.json", stateRoot: "/private/state" });
  const run = workerRunFor({ map, config, worktree: "/x", commitAuthor: undefined, workerRun: local }, pass);
  expect(run).not.toBe(local);
 });

 test("an opted-in map without a machine commit identity refuses instead of running locally", () => {
  const { config, map } = loaded("    workerBackend:\n      kind: container\n      configFile: /private/worker.json\n      stateRoot: /private/state\n");
  expect(() => workerRunFor({ map, config: { ...config, bot: {} }, worktree: "/x", commitAuthor: undefined, workerRun: local }, pass)).toThrow(GitSafetyError);
 });
});

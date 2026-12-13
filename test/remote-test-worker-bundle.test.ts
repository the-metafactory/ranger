import { buildNow } from "../src/build-now.ts";
import { ServeReader, servedMaps, stateFromJournal } from "../src/serve.ts";
import { dashboardWithPlacement } from "../src/serve-placement.ts";
import type { PlacementIntent } from "../src/remote-test/placement-intent.ts";
import { workerPool } from "./worker-pool.ts";
import { observedEvidence } from "./placement-evidence.ts";
import * as placementLedger from "../src/remote-test/placement.ts";
import { recordSupervisorVerification } from "../src/remote-test/placement-evidence.ts";
import { listPlacements, listScopePlacements } from "../src/remote-test/placement.ts";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig, type RangerConfig, type RangerMapConfig } from "../src/config.ts";
import { Journal } from "../src/journal.ts";
import * as gitOps from "../src/git-ops.ts";
import { GitSafetyError } from "../src/git-ops.ts";
import { workerRunFor } from "../src/implement.ts";
import type { SshRunner } from "../src/remote-test/ssh-client.ts";
import { WorkerRequestSchema, type WorkerRequest } from "../src/remote-test/worker-request.ts";
import { openWorkerDatabase, workerScopeId, workerRequestDigest, validateRecordedPass, workerBundleDigest, type RecordedPass } from "../src/remote-test/worker-ledger.ts";
import { serveWorker } from "../src/remote-test/worker-receiver.ts";
import { createSshWorkerTransport, lookupSshWorkerPass } from "../src/remote-test/worker-ssh.ts";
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

function loaded(extra: string, repo = "acme/widgets"): { config: RangerConfig; map: RangerMapConfig } {
 const dir = tmp();
 writeFileSync(join(dir, "ranger.yaml"), `bot:\n  identity: ivy-agent\nmaps:\n  - repo: ${repo}\n    root: 1\n${extra}`);
 const { config } = loadConfig(join(dir, "ranger.yaml"), {});
 const map = config.maps[0];
 if (map === undefined) throw Error("fixture map is missing");
 return { config, map };
}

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
 test("bundle reference records require one HEAD and valid ref names after v3 capabilities", async () => {
  const path = join(tmp(), "test.bundle");
  const sha = "b".repeat(40);
  const header = `# v3 git bundle\n@object-format=sha1\n-${sha} base\n`;
  const head = `${sha} HEAD`;
  for (const cap of ["@object-format=", "@object-format=sha256", "@unknown", "@object-format=sha1\n@object-format=sha1"]) {
   writeFileSync(path, `# v3 git bundle\n${cap}\n-${sha} base\n${head}\n\nPACK`);
   await expect(bundlePrerequisites(path)).rejects.toMatchObject({ code: "header" });
  }
  for (const refs of [`${sha} refs/heads/topic`, `${head}\n${head}`, `${head}\n${sha} refs/heads/bad..name`, `${sha}HEAD`]) {
   writeFileSync(path, header + refs + "\n\nPACK");
   await expect(bundlePrerequisites(path)).rejects.toMatchObject({ code: "header" });
  }
  writeFileSync(path, header + head + "\n" + sha + " refs/remotes/origin/main\n\nPACK");
  expect(await bundlePrerequisites(path)).toEqual([sha]);
 });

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
 const transport = (work: (c: string) => void | Promise<void>, code = 0): ContainerWorkerTransport & { saw: string[] } => {
  const saw: string[] = [];
  return {
   saw,
   async run({ sourceBundle, returnBundle, recordedBase }) {
    const root = tmp();
    const c = container(root, sourceBundle);
    saw.push(git(c, ["ls-remote", sourceBundle]));
    await work(c);
    const workerHead = git(c, ["rev-parse", "HEAD"]);
    if (code === 0 && workerHead !== recordedBase) bundle(c, returnBundle, `${recordedBase}..HEAD`);
    return { code, stdout: code === 0 ? "ok" : "failed", stderr: "", workerHead };
   },
  };
 };

 const runPass = (s: ReturnType<typeof scene>, peer: ContainerWorkerTransport) =>
  containerWorkerRun({ worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot, transport: peer })("do it", {});

 function expectCleanAt(s: ReturnType<typeof scene>, head: string) {
  expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(head);
  expect(git(s.worktree, ["status", "--porcelain"])).toBe("");
  expect(git(s.worktree, ["for-each-ref", "refs/ranger"])).toBe("");
 }

 describe("offline SSH handoff", () => {
  const target = {
   executorId: "peer", repository: "github:github.com/example/project", timeoutSeconds: 120,
   target: "worker@box", remoteCli: "/opt/ranger", remoteConfig: "/private/receiver.json",
  };

  function peer(work: (cwd: string) => void | Promise<void>, blockedReport?: string) {
   const s = scene();
   const config = { executorId: target.executorId, repository: target.repository, stateRoot: tmp(), configFile: "/private/worker.json" };
   const local = transport(work);
   const worker: ContainerWorkerTransport = { async run(input) {
    const result = await local.run(input);
    return { ...result, blockedReport, egress: { upstreamHost: "api.openai.com", requests: 1, bytes: 24, refused: 0 } };
   } };
   const serve = (input: AsyncIterable<Uint8Array>) => serveWorker(input, config, worker);
   const runner: SshRunner = async ({ input }) => ({ code: 0, stdout: JSON.stringify(await serve(input)) });
   const context = { repository: target.repository, scopeId: "sha256:" + "a".repeat(64), generation: 1, stateRoot: tmp(), runner };
   const run = (overrides: Partial<typeof context> = {}) => runPass(s, createSshWorkerTransport(target, { ...context, ...overrides }));
   return { s, context, serve, run, launches: () => local.saw.length };
  }

  const identity = { attemptId: "a".repeat(32), sessionId: "b".repeat(32) };
  function selected(f: ReturnType<typeof peer>, repository = target.repository, lane: "implement" | "research" = "implement", correlated = true) {
   const configFile = join(tmp(), "target.json");
   writeFileSync(configFile, JSON.stringify({ ...target, repository }), { mode: 0o600 });
   const { config, map } = loaded(`    workerBackend:
      kind: ssh
      configFile: ${configFile}
      stateRoot: ${f.context.stateRoot}
`, "example/project");
   let local = 0, remote = 0;
   const ctx = { config, map, worktree: f.s.worktree, commitAuthor: bot,
    workerRun: async () => { local++; return { code: 0, stdout: "", stderr: "" }; },
   };
   const runner: SshRunner = async input => { remote++; return f.context.runner(input); };
   const run = (fence: (action: string) => void = () => {}) => workerRunFor(ctx, {
    recordedBase: f.s.recorded, fetchedBaseTip: f.s.a, runner, sshFence: { nodeId: "7", generation: 3, fence, lane,
    journal: {
     workerPlacement: () => undefined,
     liveWorkFactsFor(workers) {
      expect(workers).toMatchObject([{ repo: map.repo, nodeId: "7", generation: 3 }]);
      if (!correlated) return undefined;
      return new Map(workers.map(row => [row, { ...identity, lastEvidenceAt: new Date().toISOString() }]));
     },
     withGeneration(node, repo, generation, action, apply) {
      expect([node, repo, generation]).toEqual(["7", map.repo, 3]);
      fence(action);
      return apply();
     },
    } },
   })("do it", {});
   return { run, configFile, calls: () => ({ local, remote }) };
  }

  test("an approved pool claim reaches one verified dashboard result through the worker bundle", async () => {
   const placement = { target: "auto", prefer: ["second"], exclude: ["first"] };
   await exercisePoolClaim(placement, "verified");
  });

  test("an approved pool claim shows both refusals without dispatching any worker", async () => {
   const refusedPlacement = { target: "auto" };
   await exercisePoolClaim(refusedPlacement, "refused");
  });

  const faults = {
   malformed: "failed",
   "bad reference": "failed",
   "bad capability": "failed",
   "wrong tip": "failed",
   divergent: "failed",
   "moved base": "awaiting-verification",
   infrastructure: "awaiting-verification",
  } as const;
  for (const fault of Object.keys(faults) as (keyof typeof faults)[]) {
   test(`the dashboard distinguishes a definitive Git refusal from local failure (${fault})`, async () => {
    await exercisePoolClaim({ target: "second" }, fault);
   });
  }

  async function exercisePoolClaim(placement: PlacementIntent, outcome: "verified" | "refused" | keyof typeof faults) {
   const s = scene();
   const nodeId = "7";
   const repo = "example/project";
   let local = 0, sends = 0;
   let tip = "";
   const synthetic = transport(cwd => {
    if (outcome === "divergent") git(cwd, ["checkout", "-q", "--detach", s.a]);
    tip = commit(cwd, "reviewed");
   });
   let expectedHead = s.recorded;
   const pool = await workerPool(realpathSync(tmp()), target.repository, async work => {
    const pass = await synthetic.run(work);
    if (outcome === "malformed") writeFileSync(work.returnBundle, "private invalid bundle");
    if (outcome === "bad reference") writeFileSync(work.returnBundle, `# v2 git bundle\n-${s.recorded} base\ninvalid HEAD\n\nPACK`);
    if (outcome === "bad capability") writeFileSync(work.returnBundle, `# v3 git bundle\n@object-format=\n-${s.recorded} base\n${tip} HEAD\n\nPACK`);
    if (outcome === "wrong tip") return { ...pass, workerHead: "f".repeat(40) };
    if (outcome === "moved base") expectedHead = commit(s.worktree, "local");
    if (outcome === "infrastructure") writeFileSync(join(s.worktree, ".git", "index.lock"), "");
    return pass;
   });
   if (outcome === "refused") {
    await pool.sample(0, { observedAt: Date.now() - 60_000, validUntil: Date.now() - 30_000 });
    await pool.sample(1, { testsIdle: false });
   }
   const configPath = join(s.root, "config.json");
   const journalPath = join(s.root, "journal.sqlite");
   writeFileSync(configPath, JSON.stringify({
    bot: { identity: bot.name }, state: { journalPath },
    maps: [{
     repo, root: 1, nodes: [nodeId], walk: "full", commands: { test: "bun test" },
     workerBackend: { kind: "ssh", pool: true, configFile: pool.configFile, stateRoot: pool.stateRoot },
    }],
   }));
   const { config } = loadConfig(configPath, {});
   const map = config.maps[0];
   const journal = new Journal(journalPath);
   try {
    const claim = await buildNow(nodeId, {
     config, map, configPath, journal, placement, token: "", botIdentity: bot.name, registry: {},
     readFrontier: async () => ({ frontier: [{
      ref: { id: nodeId }, node: { id: nodeId, title: "Review layout", kind: "task", autonomy: "auto", probes: [] },
      status: "open", assignees: [], blockedBy: [], author: "reviewer", url: "", typed: true,
     }] }),
     announce: async () => ({ messageId: "synthetic" }),
     claim: async (repository, id, actor) => ({ repo: repository, node: id, held: true, assignees: [actor] }),
     spawnRunNode: async () => 4242,
    });
    expect(claim).toMatchObject({ nodeId, lane: "implement", pid: 4242 });
    expect(journal.workerPlacement(map, nodeId)).toEqual(placement);
    const worker = journal.getWorker(nodeId, repo);
    if (!worker) throw Error("Missing claimed worker");
    const facts = journal.liveWorkFactsFor([worker])?.get(worker);
    if (!facts) throw Error("Missing claim identity");
    const { attemptId, sessionId } = facts;
    const { generation } = worker;
    const fence = (action: string) => journal.assertGeneration(nodeId, repo, generation, action);
    const run = workerRunFor({
     config, map, worktree: s.worktree, commitAuthor: bot, workerRun: async () => { local++; throw Error("Unexpected local worker"); },
    }, {
     recordedBase: s.recorded, fetchedBaseTip: s.a, runner: invocation => { sends++; return pool.runner(invocation); },
     sshFence: { nodeId, generation, journal, fence, lane: "implement" },
    });
    const result = await run("Review the layout", {});
    const maps = servedMaps(config);
    const reader = new ServeReader(config, maps, journalPath);
    const dashboard = () => dashboardWithPlacement(capture => stateFromJournal(config, maps, reader, new Date(), undefined, capture));
    expect(local).toBe(0);
    if (outcome !== "verified" && outcome !== "refused") {
     expect(result.code).toBe(1);
     expect(sends).toBe(1);
     expect(pool.launches).toEqual(["second"]);
     expectCleanAt(s, expectedHead);
     const observation = (await dashboard()).placement?.observations[0];
     expect(observation).toMatchObject({
      attemptId, sessionId, generation, receipt: "validated", state: faults[outcome],
      cleanup: "confirmed", slot: "released",
     });
     expect(observation?.adopted).not.toBe(true);
     expect(observation?.verified).not.toBe(true);
     expect(JSON.stringify(observation)).not.toMatch(/private invalid bundle|executor-1|return bundle refused/);
     return;
    }
    if (outcome === "verified") {
     expect(sends).toBe(1);
     expect(result.code).toBe(0);
     expect(pool.launches).toEqual(["second"]);
     expectCleanAt(s, tip);
     expect((await dashboard()).placement?.observations).toMatchObject([{
      attemptId, sessionId, generation, mode: "auto", state: "awaiting-verification", receipt: "validated", adopted: true,
     }]);
     fence("verify the adopted layout");
     expect(readFileSync(join(s.worktree, "reviewed"), "utf8")).toBe("reviewed\n");
     await recordSupervisorVerification(pool.stateRoot, {
      attemptId, sessionId, generation, repository: target.repository, scopeId: workerScopeId(target.repository, map.root, nodeId),
     }, tip);
    } else {
     expect(result.code).toBe(1);
     expect(sends).toBe(0);
     expect(pool.launches).toEqual([]);
     expectCleanAt(s, s.recorded);
    }
    const snapshot = await dashboard();
    expect(snapshot.placement?.observations).toHaveLength(1);
    expect(JSON.stringify(snapshot.placement)).not.toMatch(/executor-[01]/);
    if (outcome === "refused") {
     const refusal = snapshot.placement?.observations[0];
     expect(refusal).toMatchObject({
      mode: "auto", state: "refused", receipt: "unknown", targets: [
       { alias: "Atlas", decision: "refused", reason: "stale" },
       { alias: "Birch", decision: "refused", reason: "busy" },
      ],
     });
     expect(refusal).not.toHaveProperty("attemptId");
     expect(refusal).not.toHaveProperty("sessionId");
     return;
    }
    expect(snapshot.placement?.observations[0]).toMatchObject({
     attemptId, sessionId, generation, mode: "auto", state: "verified", receipt: "validated", adopted: true, verified: true,
     slot: "released", cleanup: "confirmed", targets: [{ decision: "selected", alias: "Birch" }],
    });
    expect(pool.launches).toEqual(["second"]);
   } finally { journal.close(); }
  }

  test("a selected worker binds its current session locally without changing the strict worker request", async () => {
   const f = peer(() => {});
   expect((await selected(f).run()).code).toBe(0);
   expect(f.launches()).toBe(1);
   const rows = await listPlacements(f.context.stateRoot, identity.attemptId);
   expect(rows).toMatchObject([{ ...identity, mode: "default", generation: 3, executorId: target.executorId, status: "receipt" }]);
  });

  for (const path of ["partial", "staged", "index.lock"]) {
   test(`an interrupted checkout with ${path} prevents SSH resubmission`, async () => {
    const f = peer(() => {});
    const map = selected(f);
    const cwd = f.s.worktree;
    const file = path === "index.lock" ? git(cwd, ["rev-parse", "--absolute-git-dir"]) + "/index.lock" : join(cwd, path);
    writeFileSync(file, "partial");
    if (path === "staged") git(cwd, ["add", path]);
    expect((await map.run()).code).toBe(1);
    expect(map.calls()).toEqual({ local: 0, remote: 0 });
    expect(readFileSync(file, "utf8")).toBe("partial");
   });
  }

  test("SSH adoption preserves ignored coordinator files", async () => {
   const f = peer(c => { commit(c, ".env"); });
   writeFileSync(join(f.s.worktree, ".git", "info", "exclude"), ".env\n");
   writeFileSync(join(f.s.worktree, ".env"), "local");
   const result = await selected(f).run();
   expect(readFileSync(join(f.s.worktree, ".env"), "utf8")).toBe("local");
   expect(result.code).toBe(1);
   expectCleanAt(f.s, f.s.recorded);
  });

  for (const extra of [true, false]) {
   test(`SSH research enforces findings-only adoption (extra file: ${extra})`, async () => {
    let head = "";
    const f = peer(c => {
     if (extra) commit(c, "out-of-scope");
     head = commit(c, "findings.md");
    });
    const result = await selected(f, target.repository, "research").run();
    expect(result.code).toBe(extra ? 1 : 0);
    expectCleanAt(f.s, extra ? f.s.recorded : head);
   });
  }

  test("an inconclusive ancestry check leaves the receipt awaiting verification", async () => {
   const f = peer(c => { commit(c, "changed"); });
   const original = gitOps.safeGit;
   const commands = spyOn(gitOps, "safeGit").mockImplementation(async (args, options) => {
    if (args.includes("--is-ancestor")) return { code: -1, timedOut: true, stderr: "", stdout: "" };
    return original(args, options);
   });
   try {
    expect((await selected(f).run()).code).toBe(1);
    expectCleanAt(f.s, f.s.recorded);
    const [record] = await listPlacements(f.context.stateRoot, identity.attemptId);
    expect(await observedEvidence(f.context.stateRoot, record)).toEqual({ receipt: "validated", revision: expect.any(String) });
   } finally { commands.mockRestore(); }
  });

  test("an elapsed deadline after fast-forward still allows adoption readback", async () => {
   let head = "";
   const f = peer(c => { head = commit(c, "work"); });
   const original = gitOps.safeGit;
   const clock = spyOn(Date, "now");
   const calls = spyOn(gitOps, "safeGit").mockImplementation(async (args, options) => {
    const result = await original(args, options);
    if (args.includes("--ff-only") && result.code === 0) clock.mockReturnValue(Date.now() + 600_000);
    return result;
   });
   try {
    expect((await selected(f).run()).code).toBe(0);
    expectCleanAt(f.s, head);
   } finally { calls.mockRestore(); clock.mockRestore(); }
  });

  const ruling = "Access policy unclear\nGap: ruling security\nResume condition: principal decides who may read";
  test("a remote ruling survives the verified receipt without moving HEAD", async () => {
   const f = peer(() => {}, ruling);
   const result = await selected(f).run();
   expect(result.blockedReport).toBe(ruling);
   expectCleanAt(f.s, f.s.recorded);
  });
  test("a remote ruling cannot accompany a changed HEAD or omit the resume condition", async () => {
   for (const f of [peer(c => { commit(c, "mixed"); }, ruling), peer(() => {}, "missing resume")]) {
    expect((await selected(f).run()).code).toBe(1);
    expectCleanAt(f.s, f.s.recorded);
   }
  });

  test("a failed adoption observation leaves the guarded fast-forward accepted and unverified", async () => {
   let head = "";
   const f = peer(c => { head = commit(c, "remote-change"); });
   const advance = spyOn(placementLedger, "advancePlacement").mockRejectedValue(Error("private ledger detail"));
   const warning = spyOn(console, "warn").mockImplementation(() => {});
   try {
    const result = await selected(f).run();
    expectCleanAt(f.s, head);
    expect(result.code).toBe(0);
    expect(warning.mock.calls).toEqual([["Ranger could not record placement adoption."]]);
    const [record] = await listPlacements(f.context.stateRoot, identity.attemptId);
    expect(await observedEvidence(f.context.stateRoot, record)).toEqual({ receipt: "validated", revision: head });
   } finally { advance.mockRestore(); warning.mockRestore(); }
  });

  test("a verification observation failure warns without leaking the ledger path or rejecting completed checks", async () => {
   const owner = { ...identity, scopeId: workerScopeId(target.repository, 1, "7"), generation: 3, repository: target.repository };
   const warning = spyOn(console, "warn").mockImplementation(() => {});
   try {
    const observed = await recordSupervisorVerification(join(tmp(), "missing-private-ledger"), owner, "f".repeat(40));
    expect(observed).not.toBe(true);
    expect(warning.mock.calls).toEqual([["Ranger could not record placement verification."]]);
   } finally { warning.mockRestore(); }
  });

  test("a loaded SSH map dispatches one generation and adopts its verified head", async () => {
   let head = "";
   const f = peer(c => { head = commit(c, "remote-change"); });
   const map = selected(f);
   expect((await map.run()).code).toBe(0);
   expect(map.calls()).toEqual({ local: 0, remote: 1 });
   expect(f.launches()).toBe(1);
   expectCleanAt(f.s, head);
   const [placement] = await listPlacements(f.context.stateRoot, identity.attemptId);
   const read = () => observedEvidence(f.context.stateRoot, placement);
   const adopted = { receipt: "validated", revision: head, adopted: true } as const;
   expect(await read()).toEqual(adopted);
   const binding = { ...identity, scopeId: placement.scopeId, generation: 3, repository: target.repository };
   for (const rejected of [{ ...binding, generation: 4 }, { ...binding, attemptId: "another" }]) {
    expect(await recordSupervisorVerification(f.context.stateRoot, rejected, head)).toBe(false);
   }
   expect(await recordSupervisorVerification(f.context.stateRoot, binding, f.s.recorded)).toBe(false);
   expect(await read()).toEqual(adopted);
   expect(await recordSupervisorVerification(f.context.stateRoot, binding, head)).toBe(true);
   expect(await read()).toEqual({ ...adopted, verified: true });
   const saved = readdirSync(f.context.stateRoot).filter(name => name.endsWith(".request.json"));
   expect(saved).toHaveLength(1);
   const request = JSON.parse(readFileSync(join(f.context.stateRoot, saved[0]), "utf8")) as unknown;
   expect(request).toMatchObject({
    scopeId: expect.stringMatching(/^sha256:[0-9a-f]{64}$/), generation: 3,
    repository: target.repository, recordedBase: f.s.recorded,
   });
  });

  test("a loaded SSH map keeps private configuration errors out of worker diagnostics", async () => {
   const map = selected(peer(() => {}));
   writeFileSync(map.configFile, JSON.stringify({ ...target, "private-setting": true }));
   const result = await map.run();
   expect(result.code).toBe(1);
   expect(result.stderr).not.toContain("private-setting");
   expect(map.calls()).toEqual({ local: 0, remote: 0 });
  });

  test("a missing attempt cannot submit an unbound worker", async () => {
   const f = peer(() => {});
   const map = selected(f, target.repository, "implement", false);
   expect((await map.run()).code).toBe(1);
   expect(map.calls()).toEqual({ local: 0, remote: 0 });
   expect(f.launches()).toBe(0);
  });

  test("a loaded SSH map refuses another repository before local or remote execution", async () => {
   const f = peer(() => {});
   const map = selected(f, "github:github.com/example/other");
   expect((await map.run()).code).toBe(1);
   expect(map.calls()).toEqual({ local: 0, remote: 0 });
   const records = await listScopePlacements(f.context.stateRoot, target.repository, workerScopeId(target.repository, 1, "7"));
   expect(records).toMatchObject([{ mode: "default", status: "refused", targets: [{ reason: "policy" }] }]);
   expect(records[0]).not.toHaveProperty("attemptId");
   expect(records[0]).not.toHaveProperty("jobId");
   expectCleanAt(f.s, f.s.recorded);
  });

  test("a loaded SSH map rejects a superseded generation before adopting returned commits", async () => {
   const f = peer(c => { commit(c, "late"); });
   const map = selected(f);
   const result = await map.run(action => { if (f.launches() > 0) throw Error(`superseded during ${action}`); });
   expect(result.code).toBe(1);
   expect(map.calls()).toEqual({ local: 0, remote: 1 });
   expect(f.launches()).toBe(1);
   expectCleanAt(f.s, f.s.recorded);
  });

  test("fast-forwards only the verified remote tip", async () => {
   let head = "";
   const f = peer(c => { head = commit(c, "changed"); });
   expect((await f.run()).code).toBe(0);
   expectCleanAt(f.s, head);
   expect(readFileSync(join(f.s.worktree, "changed"), "utf8")).toBe("changed\n");
  });

  test("a no-op leaves the original checkout clean", async () => {
   const f = peer(() => {});
   expect((await f.run()).code).toBe(0);
   expectCleanAt(f.s, f.s.recorded);
  });

  test("an untrusted author fails verification even with a matching receipt", async () => {
   const f = peer(c => { commit(c, "untrusted", upstream); });
   const result = await f.run();
   expect(result.code).toBe(1);
   expect(result.stderr).toContain("return bundle refused");
   expectCleanAt(f.s, f.s.recorded);
  });

  function savedRequest(root: string) {
   const files = readdirSync(root).filter(name => name.endsWith(".request.json"));
   expect(files).toHaveLength(1);
   return WorkerRequestSchema.parse(JSON.parse(readFileSync(join(root, files[0]), "utf8")));
  }

  function disconnected() {
   const admitted = Promise.withResolvers<boolean>();
   const resume = Promise.withResolvers<boolean>();
   const f = peer(async c => {
    admitted.resolve(true);
    await resume.promise;
    commit(c, "recovered");
   });
   const wire: Uint8Array[] = [];
   const replay = () => f.serve((async function* () { yield* wire; })());
   let terminal: ReturnType<typeof replay> | undefined;
   const drop: SshRunner = async ({ input }) => {
    for await (const chunk of input) wire.push(chunk);
    terminal = replay();
    await Promise.race([admitted.promise, terminal]);
    return { code: 255, stdout: "" };
   };
   const disconnect = async () => {
    await expect(f.run({ runner: drop })).rejects.toThrow("No verified worker result");
    const request = savedRequest(f.context.stateRoot);
    expect(request.sourceDigest).toBe(workerBundleDigest(Buffer.concat(wire.slice(1))));
    return request;
   };
   const finish = async () => {
    resume.resolve(true);
    return terminal;
   };
   return { ...f, disconnect, replay, finish };
  }

  async function pending(root: string, scope: string) {
   const db = await openWorkerDatabase(root, "worker-submissions.sqlite");
   try { return db.query("SELECT job, digest FROM pending WHERE scope=?").get(scope); }
   finally { db.close(); }
  }

  function adoptRecovered(f: ReturnType<typeof peer>, journal: Journal, request: WorkerRequest, recovered: RecordedPass) {
   const { receipt, bundle } = validateRecordedPass(request, recovered);
   if (!bundle || receipt.code !== 0 || !receipt.workerHead) throw Error("Expected a successful changed pass");
   const { s } = f;
   const { generation, deadlineMs } = request;
   expect(request).toMatchObject({
    repository: target.repository, executorId: target.executorId, scopeId: f.context.scopeId,
    base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot,
   });
   return containerWorkerRun({
    worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot,
    guard: {
     fence: action => journal.assertGeneration("7", "example/project", generation, action),
     adopt: apply => journal.withGeneration("7", "example/project", generation, "apply recovered commits", apply),
    },
    transport: { async run({ returnBundle }) {
     writeFileSync(returnBundle, bundle, { mode: 0o600, flag: "wx" });
     return { code: receipt.code, workerHead: receipt.workerHead ?? undefined, deadlineMs, stdout: "", stderr: "" };
    } },
   })(request.prompt, { timeoutMs: 30000 });
  }

  test("ambiguous send with no delivery keeps the original scope reserved", async () => {
   const f = peer(() => {});
   const drop: SshRunner = async () => ({ code: 255, stdout: "" });
   await expect(f.run({ runner: drop })).rejects.toThrow("No verified worker result");
   const { jobId } = savedRequest(f.context.stateRoot);
   await expect(lookupSshWorkerPass(target, f.context, jobId)).rejects.toThrow("unavailable");
   await expect(f.run({ generation: 2 })).rejects.toThrow("unresolved submission");
   expect(f.launches()).toBe(0);
   expectCleanAt(f.s, f.s.recorded);
  });

  describe("disconnect before acknowledgement", () => {
   test("only matching evidence releases the pending scope and duplicate delivery replays one result", async () => {
    const f = disconnected();
    try {
     const request = await f.disconnect();
     const lookup = () => lookupSshWorkerPass(target, f.context, request.jobId);
     await expect(lookup()).rejects.toThrow("unavailable");
     await expect(f.replay()).rejects.toThrow("active");
     await expect(f.run({ generation: request.generation + 1 })).rejects.toThrow("unresolved submission");
     expect(f.launches()).toBe(1);
     const original = await f.finish();
     if (!original?.receipt || !original.bundle) throw Error("Expected a terminal bundle");
     await expect(lookupSshWorkerPass({ ...target, executorId: "elsewhere" }, f.context, request.jobId)).rejects.toThrow("identity mismatch");
     const forged: SshRunner = async () => ({ code: 0, stdout: JSON.stringify({
      ...original, receipt: { ...original.receipt, sourceDigest: "sha256:" + "0".repeat(64) },
     }) });
     await expect(lookupSshWorkerPass(target, { ...f.context, runner: forged }, request.jobId)).rejects.toThrow("mismatch: sourceDigest");
     await expect(f.run()).rejects.toThrow("unresolved submission");
     expect(await pending(f.context.stateRoot, request.scopeId)).toEqual({ job: request.jobId, digest: workerRequestDigest(request) });
     const recovered = await lookup();
     expect(await pending(f.context.stateRoot, request.scopeId)).toBeNull();
     expect(recovered.receipt).toEqual(original.receipt);
     expect(recovered.bundle?.toString("base64")).toBe(original.bundle);
     expect(await f.replay()).toEqual(original);
     expect(await lookup()).toEqual(recovered);
     expectCleanAt(f.s, f.s.recorded);
     expect(f.launches()).toBe(1);
    } finally { await f.finish(); }
   });

   const repo = "example/project";
   async function recoveredPass(cancelWhileActive = false) {
    const f = disconnected();
    const journal = new Journal(join(f.s.root, "recovery.sqlite"));
    try {
     journal.upsertWorker({ nodeId: "7", repo, root: 1, status: "running" });
     const generation = journal.beginGeneration("7", repo);
     const request = await f.disconnect();
     expect(request.generation).toBe(generation);
     if (cancelWhileActive) expect(journal.requestStop("7", repo, generation, "cancel", new Date())).toBe(true);
     await f.finish();
     const recovered = await lookupSshWorkerPass(target, f.context, request.jobId);
     const apply = () => adoptRecovered(f, journal, request, recovered);
     return { ...f, journal, generation, request, recovered, apply };
    } catch (error) {
     journal.close();
     await f.finish();
     throw error;
    }
   }

   test("a current recovered pass advances HEAD once", async () => {
    const f = await recoveredPass();
    try {
     expect((await f.apply()).code).toBe(0);
     expectCleanAt(f.s, f.recovered.receipt.workerHead!);
     expect((await f.apply()).code).toBe(1);
     expect(git(f.s.worktree, ["rev-list", "--count", f.s.recorded + "..HEAD"])).toBe("1");
     expect(f.launches()).toBe(1);
    } finally { f.journal.close(); }
   });

   test("a cancelled pass stays fenced after replacement", async () => {
    const f = await recoveredPass(true);
    try {
     const result = await f.apply();
     expect(result.code).toBe(1);
     expect(result.stderr).toContain("superseded");
     expectCleanAt(f.s, f.s.recorded);
     expect(f.journal.beginGeneration("7", repo)).toBe(f.generation + 1);
     f.journal.upsertWorker({ nodeId: "7", repo, root: 1, status: "running" });
     expect((await f.apply()).stderr).toContain("superseded by 2");
     expectCleanAt(f.s, f.s.recorded);
     expect(f.launches()).toBe(1);
    } finally { f.journal.close(); }
   });

   test("recovery preserves the original deadline", async () => {
    const f = await recoveredPass();
    const clock = spyOn(Date, "now").mockReturnValue(f.request.deadlineMs + 1);
    try {
     const late = await f.apply();
     expect(late.code).toBe(1);
     expect(late.stderr).toContain("deadline expired before adoption");
     expectCleanAt(f.s, f.s.recorded);
     expect(f.launches()).toBe(1);
    } finally {
     clock.mockRestore();
     f.journal.close();
    }
   });
  });

  test("a dropped reply and duplicate submission recover the original result with one launch", async () => {
   const f = peer(c => { commit(c, "changed"); });
   const wire: Uint8Array[] = [];
   const replay = () => f.serve((async function* () { yield* wire; })());
   let original: Awaited<ReturnType<typeof replay>> | undefined;
   const drop: SshRunner = async ({ input }) => {
    for await (const chunk of input) wire.push(chunk);
    original = await replay();
    return { code: 255, stdout: "" };
   };
   await expect(f.run({ runner: drop })).rejects.toThrow("No verified worker result");
   if (!original?.receipt || !original.bundle) throw Error("Expected a changed worker result");
   await expect(f.run()).rejects.toThrow("unresolved submission");
   expect(await replay()).toEqual(original);
   const { jobId } = savedRequest(f.context.stateRoot);
   const recovered = await lookupSshWorkerPass(target, f.context, jobId);
   expect(recovered.receipt).toEqual(original.receipt);
   expect(recovered.bundle?.toString("base64")).toEqual(original.bundle);
   expect(f.launches()).toBe(1);
   expectCleanAt(f.s, f.s.recorded);
  });

  test("an older generation is refused and cannot replay a stale result", async () => {
   const f = peer(() => {});
   expect((await f.run()).code).toBe(0);
   const saved = readdirSync(f.context.stateRoot).find(name => name.endsWith(".receipt.json"));
   if (!saved) throw Error("Missing receipt");
   expect((await f.run({ generation: 2 })).code).toBe(0);
   await expect(lookupSshWorkerPass(target, f.context, saved.split(".")[0])).rejects.toThrow("stale");
   const send = spyOn(f.context, "runner");
   await expect(f.run()).rejects.toThrow("conflicting assignment");
   expect(send).not.toHaveBeenCalled();
   expect(f.launches()).toBe(2);
   expectCleanAt(f.s, f.s.recorded);
  });
 });

 test("a readback deadline exception requires reconciliation after a merge attempt", async () => {
  const s = scene();
  const original = gitOps.safeGit;
  const clock = spyOn(Date, "now");
  let merged = false;
  const calls = spyOn(gitOps, "safeGit").mockImplementation(async (args, options) => {
   const result = await original(args, options);
   if (merged) clock.mockReturnValue(Date.now() + 60_000);
   if (args.includes("--ff-only")) merged = true;
   return result;
  });
  try {
   const result = await containerWorkerRun({
    worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot,
    transport: transport(c => { commit(c, "work"); }),
    guard: { fence: () => {}, adopt: apply => apply() },
   })("do it", {});
   expect(merged).toBeTrue();
   expect(result.code).toBe(1);
   expect(result.stderr).toContain("reconcile the worker HEAD");
  } finally { calls.mockRestore(); clock.mockRestore(); }
 });

 test("a timed out merge with a partial checkout requires reconciliation", async () => {
  const s = scene();
  const original = gitOps.safeGit;
  const clock = spyOn(Date, "now");
  const calls = spyOn(gitOps, "safeGit").mockImplementation(async (args, options) => {
   if (!args.includes("--ff-only")) return original(args, options);
   writeFileSync(join(s.worktree, "b"), "partially updated");
   clock.mockReturnValue(Date.now() + 60_000);
   return { code: -1, stdout: "", stderr: "", timedOut: true };
  });
  try {
   const result = await containerWorkerRun({
    worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot,
    transport: transport(c => { commit(c, "work"); }),
    guard: { fence: () => {}, adopt: apply => apply() },
   })("do it", { timeoutMs: 20_000 });
   expect(result.code).toBe(1);
   expect(result.stderr).toContain("reconcile the worker HEAD");
   expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(s.recorded);
  } finally { calls.mockRestore(); clock.mockRestore(); }
 });

 test("Git preparation and verification use the remaining pass budget", async () => {
  const s = scene();
  const commands = spyOn(gitOps, "safeGit");
  try {
   const result = await containerWorkerRun({
    worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot,
    transport: transport(c => { commit(c, "work"); }),
    guard: { fence: () => {}, adopt: apply => apply() },
   })("do it", { timeoutMs: 20_000 });
   expect(result.code).toBe(0);
   const calls = commands.mock.calls.filter(([args]) => !args.includes("update-ref"));
   expect(calls.some(([args]) => args.includes("create"))).toBeTrue();
   expect(calls.some(([args]) => args.includes("fetch"))).toBeTrue();
   const merge = calls.findIndex(([args]) => args.includes("--ff-only"));
   expect(merge).toBeGreaterThan(0);
   for (const [, options] of calls.slice(0, merge + 1)) expect(options.timeoutMs).toBeLessThanOrEqual(20_000);
   const readback = calls.slice(merge + 1);
   expect(readback.some(([args]) => args.includes("status"))).toBeTrue();
   for (const [, options] of readback) expect(options.timeoutMs).toBeLessThanOrEqual(30_000);
  } finally { commands.mockRestore(); }
 });

 test("a pass that expires in preparation never reaches the SSH transport", async () => {
  const s = scene();
  const peer = transport(() => {});
  const result = await containerWorkerRun({
   worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot,
   transport: peer, guard: { fence: () => {}, adopt: apply => apply() },
  })("do it", { timeoutMs: 1 });
  expect(result.code).toBe(1);
  expect(peer.saw).toHaveLength(0);
 });

 test("adoption stops before merging when the pass has exhausted its deadline", async () => {
  const s = scene();
  const peer = transport(c => { commit(c, "late"); });
  const result = await containerWorkerRun({
   worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot,
   transport: { async run(input) { return { ...await peer.run(input), deadlineMs: Date.now() - 1 }; } },
   guard: { fence: () => {}, adopt: apply => apply() },
  })("do it", {});
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("deadline expired before adoption");
  expectCleanAt(s, s.recorded);
 });

 for (const replaced of [false, true]) {
  test(`the generation lock ${replaced ? "rejects a replaced owner" : "covers the Git fast-forward"} at adoption`, async () => {
   const s = scene();
   const journal = new Journal(join(s.root, "journal.sqlite"));
   const other = new Journal(journal.path);
   try {
    const repo = "example/project";
    journal.upsertWorker({ nodeId: "7", repo, root: 1, status: "running" });
    const generation = journal.beginGeneration("7", repo);
    const replace = () => other.beginGeneration("7", repo);
    let head = "", adopted = "";
    const result = await containerWorkerRun({
     worktree: s.worktree, base: "main", recordedBase: s.recorded, fetchedBaseTip: s.a, author: bot,
     transport: transport(c => { head = commit(c, "work"); }),
     guard: { fence: action => { journal.assertGeneration("7", repo, generation, action); },
     adopt: apply => {
      if (replaced) replace();
      return journal.withGeneration("7", repo, generation, "apply returned commits", async () => {
       expect(replace).toThrow();
       other.upsertWorker({ nodeId: "8", repo, root: 1, status: "running" });
       expect(other.beginGeneration("8", repo)).toBe(1);
       await apply();
       adopted = git(s.worktree, ["rev-parse", "HEAD"]);
      });
     } },
    })("do it", {});
    expect(result.code).toBe(replaced ? 1 : 0);
    if (replaced) expect(result.stderr).toContain("superseded");
    expect(adopted).toBe(replaced ? "" : head);
    expectCleanAt(s, replaced ? s.recorded : head);
    if (!replaced) replace();
    expect(journal.getWorker("7", repo)?.generation).toBe(generation + 1);
   } finally {
    other.close();
    journal.close();
   }
  });
 }

 for (const reported of ["missing", "unchanged", "different"]) {
  test(`refuses a real bundle when the reported head is ${reported}`, async () => {
   const s = scene();
   const t = transport(c => { commit(c, "work"); });
   const result = await runPass(s, { async run(input) {
    const output = await t.run(input);
    if (reported === "missing") delete output.workerHead;
    else output.workerHead = reported === "unchanged" ? s.recorded : s.a;
    return output;
   } });
   expect(result.code).toBe(1);
   expect(result.stderr).toContain("worker head");
   expectCleanAt(s, s.recorded);
  });
 }

 test("refuses a no-op report with a bundle that ends at the recorded base", async () => {
  const s = scene();
  const result = await runPass(s, { async run(input) {
   bundle(s.worktree, input.returnBundle, `${s.a}..HEAD`);
   return { code: 0, workerHead: s.recorded, stdout: "", stderr: "" };
  } });
  expect(result.code).toBe(1);
  expectCleanAt(s, s.recorded);
 });

 test("never dispatches a source revision different from the recorded base", async () => {
  const s = scene();
  const moved = commit(s.worktree, "moved");
  let dispatched = false;
  const result = await runPass(s, { async run() {
   dispatched = true;
   return { code: 0, workerHead: s.recorded, stdout: "", stderr: "" };
  } });
  expect(dispatched).toBe(false);
  expect(result.code).toBe(1);
  expectCleanAt(s, moved);
 });

 test("refuses a no-op if the source head moves while the worker runs", async () => {
  const s = scene();
  let moved = "";
  const result = await runPass(s, { async run() {
   moved = commit(s.worktree, "moved");
   return { code: 0, workerHead: s.recorded, stdout: "", stderr: "" };
  } });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("HEAD moved");
  expectCleanAt(s, moved);
 });

 test("refuses a still fast-forwardable HEAD moved during bundle verification", async () => {
  const s = scene();
  const path = process.env.PATH;
  const real = Bun.which("git");
  if (!real) throw Error("git required");
  const bin = tmp();
  writeFileSync(join(bin, "git"), `#!/bin/sh
case "$*" in
 *"update-ref -d refs/ranger/quarantine/"*) "${real}" -c core.hooksPath=/dev/null checkout -q --detach HEAD~1 || exit 1 ;;
esac
exec "${real}" "$@"
`, { mode: 0o755 });
  process.env.PATH = `${bin}:${path}`;
  try {
   const result = await runPass(s, transport(c => { commit(c, "work"); }));
   expect(result.code).toBe(1);
   expect(result.stderr).toContain("HEAD moved");
   expectCleanAt(s, s.a);
  } finally {
   if (path === undefined) delete process.env.PATH;
   else process.env.PATH = path;
  }
 });

 test("carries the base tip in the source bundle and fast-forwards to the verified tip", async () => {
  const s = scene();
  const t = transport(c => { commit(c, "work"); });
  const result = await runPass(s, t);
  expect(result.code).toBe(0);
  expect(t.saw[0]).toContain("refs/remotes/origin/main");
  expect(git(s.worktree, ["rev-parse", "HEAD~1"])).toBe(s.recorded);
 });

 test("a refused bundle fails the pass and leaves the worktree where it was", async () => {
  const s = scene();
  const t = transport(c => { commit(c, "work", upstream); });
  const result = await runPass(s, t);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("return bundle refused");
  expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(s.recorded);
 });

 test("a pass that commits nothing succeeds without a return bundle", async () => {
  const s = scene();
  const t: ContainerWorkerTransport = { async run() { return { code: 0, stdout: "ok", stderr: "", workerHead: s.recorded }; } };
  const result = await runPass(s, t);
  expect(result.code).toBe(0);
  expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(s.recorded);
 });

 test("a worker head above the recorded base without a bundle fails the pass", async () => {
  const s = scene();
  const t: ContainerWorkerTransport = { async run() { return { code: 0, stdout: "ok", stderr: "", workerHead: "c".repeat(40) }; } };
  const result = await runPass(s, t);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("no return bundle");
  expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(s.recorded);
 });

 test("a successful transport that writes no return bundle fails the pass", async () => {
  const s = scene();
  const t: ContainerWorkerTransport & { saw: string[] } = { saw: [], async run() { return { code: 0, stdout: "ok", stderr: "" }; } };
  const result = await runPass(s, t);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("no return bundle");
  expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(s.recorded);
 });

 test("a dangling symlink cannot substitute for an absent bundle", async () => {
  const s = scene();
  const result = await runPass(s, { async run({ returnBundle }) {
   symlinkSync("absent", returnBundle);
   return { code: 0, stdout: "", stderr: "", workerHead: s.recorded };
  } });
  expect(result.code).toBe(1);
  expectCleanAt(s, s.recorded);
 });

 test("a directory in place of the return bundle fails the pass", async () => {
  const s = scene();
  const t: ContainerWorkerTransport & { saw: string[] } = { saw: [], async run({ returnBundle }) { mkdirSync(returnBundle); return { code: 0, stdout: "", stderr: "", workerHead: s.recorded }; } };
  const result = await runPass(s, t);
  expect(result.code).toBe(1);
  expect(git(s.worktree, ["rev-parse", "HEAD"])).toBe(s.recorded);
 });
});

describe("worker backend selection", () => {
 const local = async () => ({ code: 0, stdout: "", stderr: "" });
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

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { scoutMaps } from "../src/cli.ts";
import { loadConfig, type RangerConfig } from "../src/config.ts";
import type { runCmd, RunResult } from "../src/exec.ts";
import { auditCacheKey, cachedOpenClaims, readFrontier } from "../src/frontier-cache.ts";
import { assertWriteIdentity } from "../src/identity.ts";
import { Journal, openJournal } from "../src/journal.ts";
import { RunMemo } from "../src/run-memo.ts";
import { assertReadOnlyToken, ReadOnlyTokenCache } from "../src/token-gate.ts";
import { walk } from "../src/walk.ts";
import { fixturesBin } from "./support.ts";

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });
const headers = (body: string) => ok(["HTTP/2.0 200 OK", "X-OAuth-Scopes: ", "", body].join("\r\n"));
const isSentinel = (path: string) => /^repos\/[^/]+\/[^/]+\/issues(\/events)?\?/.test(path);

function fakeGitHub(sentinel: (path: string) => string = () => "2026-12-10T00:00:00Z") {
 const calls: string[] = [];
 const runner: typeof runCmd = async (_bin, args) => {
  const path = args[1] ?? "";
  calls.push(path);
  if (path === "/user") return args.includes("-i") ? headers('{"login":"scout-test"}') : ok("ivy-bot\n");
  if (path.includes("/issues/events?")) return ok("99\n");
  if (path.includes("/issues?")) return ok(`${sentinel(path)}\n`);
  if (path.startsWith("repos/")) return headers(`{"full_name":"${path.slice(6)}"}`);
  return { code: 1, stdout: "", stderr: `unhandled ${path}` };
 };
 return { calls, runner, count: (match: (path: string) => boolean) => calls.filter(match).length };
}

function fakeSoma() {
 const calls: string[] = [];
 let auditDown = false;
 const runner: typeof runCmd = async (_bin, args) => {
  const [, verb, id, , repo] = args;
  calls.push(`${verb} ${repo} ${id}`);
  if (verb === "frontier") {
   return ok(JSON.stringify({ repo, root: id, frontier: [{
    ref: { id: "20" }, node: { id: "20", title: "Build it", kind: "task", autonomy: "auto", probes: [] },
    status: "open", assignees: [], blockedBy: [], author: "alice", typed: true, url: "",
   }] }));
  }
  if (verb === "audit") {
   if (auditDown) return { code: 1, stdout: "", stderr: "audit exploded" };
   return ok(JSON.stringify({ repo, root: id, nodes: 4, closedWithoutReceipt: ["7"], openWithoutCheckpoint: [], openClaimed: [{ id: "16", assignees: ["alice"] }] }));
  }
  return ok(JSON.stringify({ repo, ref: { id }, node: { id, title: "Claimed", kind: "task", autonomy: "auto" }, status: "open", assignees: ["alice"], blockedBy: [], author: "alice", typed: true, url: "" }));
 };
 return { calls, runner, failAudit: () => { auditDown = true; }, verbs: (verb: string) => calls.filter((call) => call.startsWith(`${verb} `)) };
}

function scoutRig() {
 const dir = mkdtempSync(join(tmpdir(), "ranger-calls-"));
 const configPath = join(dir, "ranger.yaml");
 writeFileSync(configPath, stringify({ version: 1,
  maps: [
   { repo: "acme/widgets", root: 1, walk: "full" },
   { repo: "acme/widgets", root: 5, walk: "full" },
   { repo: "acme/widgets", root: 9, walk: "full" },
   { repo: "acme/gadgets", root: 3, walk: "none" },
  ],
  auth: { readOnlyTokens: { "acme/*": "RO" } },
  state: { journalPath: join(dir, "state.sqlite") },
 }));
 const config = loadConfig(configPath).config;
 const journal = openJournal(config);
 let widgets = "2026-12-10T00:00:00Z";
 const gh = fakeGitHub((path) => path.startsWith("repos/acme/widgets/") ? widgets : "2026-12-10T00:00:00Z");
 const soma = fakeSoma();
 const scout = (now: Date) => {
  const cache = new ReadOnlyTokenCache(() => now.getTime());
  return scoutMaps(config, {
   journal,
   now: () => now,
   gh: gh.runner,
   soma: soma.runner,
   gate: (c: RangerConfig, repo: string) => assertReadOnlyToken(c, repo, { RO: "github_pat_ro" }, gh.runner, cache),
  });
 };
 return {
  gh, soma, scout, journal,
  moveWidgets: (to: string) => { widgets = to; },
  reset: () => { gh.calls.length = 0; soma.calls.length = 0; },
  close: () => { journal.close(); rmSync(dir, { recursive: true, force: true }); },
 };
}

describe("ranger scout — GitHub calls per run (node #618)", () => {
 const start = new Date("2026-12-10T12:00:00Z");
 const later = (minutes: number) => new Date(start.getTime() + minutes * 60_000);

 test("one run gates each token once and each repo once, and reads each repo's sentinel once", async () => {
  const r = scoutRig();
  try {
   const report = await r.scout(start);
   expect(report.maps.every((m) => m.ok)).toBe(true);
   expect(report.identity.login).toBe("scout-test");
   expect(r.gh.count((p) => p === "/user")).toBe(1);
   expect(r.gh.count((p) => p === "repos/acme/widgets")).toBe(1);
   expect(r.gh.count((p) => p === "repos/acme/gadgets")).toBe(1);
   expect(r.gh.count((p) => isSentinel(p) && p.startsWith("repos/acme/widgets/"))).toBe(2);
   expect(r.gh.count((p) => isSentinel(p) && p.startsWith("repos/acme/gadgets/"))).toBe(2);
  } finally {
   r.close();
  }
 });

 test("a warm cache serves the frontier and audit with no soma frontier or audit subprocess", async () => {
  const r = scoutRig();
  try {
   await r.scout(start);
   expect(r.soma.verbs("frontier")).toHaveLength(4);
   expect(r.soma.verbs("audit")).toHaveLength(4);
   r.reset();
   const report = await r.scout(later(5));
   expect(r.soma.verbs("frontier")).toEqual([]);
   expect(r.soma.verbs("audit")).toEqual([]);
   const widgets = report.maps.find((m) => m.root === 1);
   expect(widgets?.ok).toBe(true);
   expect(widgets?.frontier.map((n) => n.id)).toEqual(["20"]);
   expect(widgets?.receiptLessCloses).toEqual(["7"]);
   expect(widgets?.auditNodes).toBe(4);
   expect(widgets?.claims.map((c) => [c.id, c.title])).toEqual([["16", "Claimed"]]);
   expect(r.gh.count(isSentinel)).toBe(4);
  } finally {
   r.close();
  }
 });

 test("a moved sentinel re-reads the frontier only; an audit older than the max age is re-read once per map", async () => {
  const r = scoutRig();
  try {
   await r.scout(start);
   r.reset();
   r.moveWidgets("2026-12-10T12:01:00Z");
   await r.scout(later(5));
   expect(r.soma.verbs("frontier").map((c) => c.split(" ")[1])).toEqual(Array(3).fill("github:github.com/acme/widgets"));
   expect(r.soma.verbs("audit")).toEqual([]);
   r.reset();
   await r.scout(later(59));
   expect(r.soma.verbs("audit")).toEqual([]);
   await r.scout(later(61));
   expect(r.soma.verbs("frontier")).toEqual(["frontier github:github.com/acme/gadgets 3"]);
   expect(r.soma.verbs("audit").map((c) => c.split(" ").slice(1).join(" ")).sort()).toEqual([
    "github:github.com/acme/gadgets 3",
    "github:github.com/acme/widgets 1",
    "github:github.com/acme/widgets 5",
    "github:github.com/acme/widgets 9",
   ]);
   r.reset();
   await r.scout(later(62));
   expect(r.soma.verbs("audit")).toEqual([]);
  } finally {
   r.close();
  }
 });
});

describe("scout audit errors and cached claims (node #618)", () => {
 const start = new Date("2026-12-10T12:00:00Z");

 test("a failed audit refresh reports soma's error, not 'not read yet'", async () => {
  const r = scoutRig();
  try {
   r.journal.setHealth(auditCacheKey("acme/widgets", 1), JSON.stringify({
    good: { fetchedAt: start.toISOString(), notReady: [], prints: {}, openClaimed: [] },
   }));
   r.soma.failAudit();
   const report = await r.scout(new Date(start.getTime() + 60_000));
   const widgets = report.maps.find((m) => m.root === 1);
   expect(widgets?.ok).toBe(false);
   expect(widgets?.error).toContain("audit exploded");
   expect(widgets?.error).not.toContain("not read yet");
  } finally {
   r.close();
  }
 });

 test("open claims come from the audit's findings, and from an entry cached before them", async () => {
  const r = scoutRig();
  try {
   await r.scout(start);
   const stored = JSON.parse(r.journal.getHealth(auditCacheKey("acme/widgets", 1)) ?? "{}");
   expect(stored.good.openClaimed).toBeUndefined();
   expect(cachedOpenClaims(r.journal, "acme/widgets", 1)?.claims).toEqual([{ id: "16", assignees: ["alice"] }]);
   r.journal.setHealth(auditCacheKey("acme/widgets", 5), JSON.stringify({
    good: { fetchedAt: start.toISOString(), notReady: [], prints: {}, openClaimed: [{ id: "30", assignees: ["bob"] }] },
   }));
   expect(cachedOpenClaims(r.journal, "acme/widgets", 5)?.claims).toEqual([{ id: "30", assignees: ["bob"] }]);
  } finally {
   r.close();
  }
 });
});

describe("per-run memos (node #618)", () => {
 test("frontier reads in one run share the sentinel per repo and token, never across tokens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-sentinel-"));
  const journal = new Journal(join(dir, "state.sqlite"));
  try {
   const gh = fakeGitHub();
   const soma = fakeSoma();
   const memo = new RunMemo();
   const read = (root: number, token: string) => readFrontier({
    journal, repo: "acme/widgets", root, token: { token, source: "RO" },
    policy: { floor: 0, cooldownMs: 60_000 }, maxAgeMs: 60 * 60_000, now: new Date(),
    runner: soma.runner, gh: gh.runner, memo,
   });
   for (const root of [1, 5, 9]) await read(root, "token-a");
   expect(gh.count(isSentinel)).toBe(2);
   await read(1, "token-b");
   expect(gh.count(isSentinel)).toBe(4);
  } finally {
   journal.close();
   rmSync(dir, { recursive: true, force: true });
  }
 });

 test("write identity resolves GET /user once per write token in a run, and retries a failure", async () => {
  const config = { auth: { readOnlyTokens: {}, writeTokens: {}, defaultWriteTokenEnv: "W" }, bot: {}, principal: { login: "alice" } } as unknown as RangerConfig;
  let fail = true;
  const calls: (string | undefined)[] = [];
  const runner: typeof runCmd = async (_bin, _args, opts) => {
   calls.push(opts?.env?.GH_TOKEN);
   if (opts?.env?.GH_TOKEN === "ghp_down" && fail) { fail = false; return { code: 1, stdout: "", stderr: "down" }; }
   return ok("ivy-bot\n");
  };
  const memo = new RunMemo();
  for (const repo of ["acme/a", "acme/b", "acme/a"]) {
   expect((await assertWriteIdentity(config, repo, { W: "ghp_write" }, runner, memo)).botIdentity).toBe("ivy-bot");
  }
  expect(calls).toEqual(["ghp_write"]);
  await assertWriteIdentity(config, "acme/a", { W: "ghp_other" }, runner, memo);
  expect(calls).toEqual(["ghp_write", "ghp_other"]);
  await expect(assertWriteIdentity(config, "acme/a", { W: "ghp_down" }, runner, memo)).rejects.toThrow();
  await assertWriteIdentity(config, "acme/a", { W: "ghp_down" }, runner, memo);
  await assertWriteIdentity(config, "acme/a", { W: "ghp_down" }, runner, new RunMemo());
  expect(calls).toEqual(["ghp_write", "ghp_other", "ghp_down", "ghp_down", "ghp_down"]);
 });
});

describe("the walk — GitHub calls per tick (node #618)", () => {
 test("N maps on one repo: one sentinel read and one write-identity GET /user per tick", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ranger-walk-calls-"));
  const roots = [1, 5, 9];
  const configPath = join(dir, "ranger.yaml");
  writeFileSync(configPath, stringify({ version: 1,
   maps: roots.map((root) => ({ repo: "acme/widgets", root, walk: "full", commands: { test: "bun test" } })),
   auth: { defaultWriteTokenEnv: "RANGER_WRITE_TEST", defaultTokenEnv: "RANGER_RO_TEST" },
   bot: { identity: "ivy-bot" }, state: { journalPath: join(dir, "journal.sqlite") },
  }));
  const data = join(dir, "data");
  mkdirSync(data);
  for (const root of roots) {
   writeFileSync(join(data, `acme__widgets-frontier-${root}.json`), JSON.stringify({ repo: "acme/widgets", root: String(root), frontier: [] }));
   writeFileSync(join(data, `acme__widgets-audit-${root}.json`), JSON.stringify({ repo: "acme/widgets", root: String(root), nodes: 0, closedWithoutReceipt: [], openWithoutCheckpoint: [], openClaimed: [] }));
  }
  const state = join(dir, "graph.json");
  writeFileSync(state, JSON.stringify({ nodes: {}, decisions: [] }));
  const ghLog = join(dir, "gh-calls.log");
  writeFileSync(ghLog, "");
  const env = { PATH: `${fixturesBin}:${process.env.PATH ?? ""}`, FAKE_SOMA_DIR: data, FAKE_SOMA_STATE: state, FAKE_GH_CALLS: ghLog,
   RANGER_WRITE_TEST: "ghp_write", RANGER_RO_TEST: "ghp_readonly", RANGER_NO_SPAWN: "1" };
  const saved = { ...process.env };
  const config = loadConfig(configPath).config;
  const journal = openJournal(config);
  try {
   Object.assign(process.env, env);
   const result = await walk({ config, configPath, journal });
   expect(result.maps.map((m) => m.gated)).toEqual([false, false, false]);
   const logged = readFileSync(ghLog, "utf8").split("\n").filter(Boolean);
   expect(logged.filter(isSentinel)).toHaveLength(2);
   expect(logged.filter((p) => p === "/user")).toHaveLength(1);
  } finally {
   for (const key of Object.keys(env)) if (saved[key] === undefined) Reflect.deleteProperty(process.env, key);
   Object.assign(process.env, saved);
   journal.close();
   rmSync(dir, { recursive: true, force: true });
  }
 });
});

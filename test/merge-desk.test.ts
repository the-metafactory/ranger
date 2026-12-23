import { githubCiVerdict } from "../src/github-ci.ts";
import { describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { loadConfig } from "../src/config.ts";
import { openJournal } from "../src/journal.ts";
import { mergeGateNow, recordOperatorReview, runMergeDesk } from "../src/merge-desk.ts";
import type { ForgePort } from "../src/implement.ts";
import { ciFixMarker, ciRerunMarker, probeMarker } from "./pass-markers.ts";
import type { IssueComment, ChangeRequest } from "../src/forge.ts";
import type { CheckRun } from "../src/github.ts";
import { CI_FAILED_PARK_OUTCOME, ciNotSentBackOutcome, mergeGateFailedOutcome, needsEyeCiRecoveredOutcome, reviewCapOutcome } from "../src/outcomes.ts";
import { createCanonicalRepo, GIT_ENV } from "./support.ts";
import { runCmd } from "../src/exec.ts";

const GAME = "acme/seelite";
const BOT = "ivy-bot";
const CERTIFIED = "a".repeat(40);
const MOVED = "b".repeat(40);
const CI_PARK = mergeGateFailedOutcome({ check: "ci-green", reason: "CI failed: deploy=cancelled" });

const review = (sha: string, blockers = 0, majors = 0, round = 3): IssueComment => ({
 id: 10 + round, author: BOT, body: `<!-- ranger:review round=${round} sha=${sha} blockers=${blockers} majors=${majors} nits=0 -->`,
});
const probes = (sha: string): IssueComment => ({
 id: 2, author: BOT, body: probeMarker({ sha, passed: true, selected: "2", mode: "semantic" }),
});

/** A forge with only the calls the merge desk may make; anything else throws. */
function fakeGitHub(opts: { head?: string; comments: IssueComment[]; ci: CheckRun[]; labels?: string[]; merged?: boolean; state?: "open" | "closed" | "merged"; title?: string; body?: string; onGetPr?: () => void }) {
 const calls: string[] = [];
 const merges: { n: number; sha: string }[] = [];
 const deletions: { repo: string; branch: string; token: string }[] = [];
 const forbidden = (name: string) => async () => { throw new Error(`unexpected GitHub call: ${name}`); };
 const github: ForgePort = {
  findPrByHead: forbidden("findPrByHead"),
  createDraftPr: forbidden("createDraftPr"),
  updatePrBody: forbidden("updatePrBody"),
  markReady: forbidden("markReady"),
  postComment: forbidden("postComment"),
  getPr: async (_repo, number) => {
   calls.push("getPr");
   opts.onGetPr?.();
   return {
    iid: number, state: opts.state ?? (opts.merged ? "merged" : "open"), draft: false, title: opts.title ?? "Repair the deploy step (node #96)",
    headRef: "node/96", headSha: opts.head ?? CERTIFIED, baseRef: "main",
    mergeState: "mergeable", body: opts.body ?? "", mergeCommitSha: null, mergedBy: null, webUrl: "", author: BOT,
   } satisfies ChangeRequest;
  },
  listComments: async () => { calls.push("listComments"); return opts.comments; },
  ciVerdictFor: async (repo) => { calls.push("ciVerdictFor"); return githubCiVerdict(repo, opts.ci); },
  issueLabels: async () => { calls.push("issueLabels"); return opts.labels ?? []; },
  mergePr: async (_repo, n, sha) => { calls.push("mergePr"); merges.push({ n, sha }); return { status: "merged" as const }; },
  deleteBranch: async (repo, branch, token) => { calls.push("deleteBranch"); deletions.push({ repo, branch, token }); },
 };
 return { github, calls, merges, deletions };
}

const GREEN: CheckRun[] = [{ id: 7, name: "deploy", status: "completed", conclusion: "success" } as CheckRun];
const FAILING: CheckRun[] = [{ id: 9, name: "build", status: "completed", conclusion: "failure" } as CheckRun];
/** A CI fix marker: `sha` the fix commit, `red` the head it answered (one hex char repeated, or a full SHA). */
const ciFix = (sha: string, red: string): IssueComment => ({
 id: 30, author: BOT, body: ciFixMarker({ sha: sha.length === 1 ? sha.repeat(40) : sha, red: red.length === 1 ? red.repeat(40) : red, reason: "CI failed: build=failure" }),
});

function rig(map: { autoMerge?: boolean; probe?: boolean } = {}) {
 const dir = mkdtempSync(join(tmpdir(), "ranger-merge-desk-"));
 const configPath = join(dir, "ranger.yaml");
 writeFileSync(configPath, stringify({
  version: 1,
  maps: [{
   repo: GAME, root: 460, walk: "full", autoMerge: map.autoMerge ?? true,
   commands: { test: "bun test", ...(map.probe === true ? { probe: "npm run probe:gpu" } : {}) },
   discord: { tokenEnv: "RANGER_DISCORD_TOKEN", channelId: "1234567890" },
  }],
  bot: { identity: BOT },
  auth: { defaultWriteTokenEnv: "RANGER_WRITE_TEST" },
  state: { journalPath: join(dir, "state.sqlite") },
 }));
 const config = loadConfig(configPath).config;
 const journal = openJournal(config);
 journal.upsertWorker({
  root: 460, nodeId: "96", repo: GAME, lane: "implement", status: "parked", phase: "awaiting-merge",
  prNumber: 709, verdictSha: CERTIFIED, verdictBlockers: 0, outcome: CI_PARK,
 });
 const posts: string[] = [];
 const spawned: string[] = [];
 const desk = (github: ForgePort) => runMergeDesk({
  config, journal, map: config.maps[0], token: "unused", botIdentity: BOT, github,
  post: async (content) => { posts.push(content); return `msg-${posts.length}`; },
  spawn: async (id) => { spawned.push(id); return 4242; },
 });
 const events = (kind: string) => journal.listNodeEvents(GAME, "96").filter((e) => e.kind === kind);
 return { dir, config, journal, desk, posts, spawned, events, close() { journal.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function needsRebaseDesk(r: ReturnType<typeof rig>, head: string) {
 const gh = fakeGitHub({ head, comments: [review(head)], ci: GREEN });
 const get = gh.github.getPr;
 gh.github.getPr = async (...args) => ({ ...await get(...args), mergeState: "needs-rebase" });
 const rebases: string[] = [];
 gh.github.rebasePr = async (_repo, _n, sha) => { rebases.push(sha); return { status: "pending", requested: true, reason: "updating" }; };
 return { gh, rebases, run: () => r.desk(gh.github) };
}

describe("node #470 — remote branch deletion after squash merge", () => {
 test("a successful merge deletes the PR head and preserves the local worktree", async () => {
  const r = rig();
  try {
   const worktree = join(r.dir, "node-worktree");
   mkdirSync(worktree);
   const sentinel = join(worktree, "local.txt");
   writeFileSync(sentinel, "local worktree sentinel");
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null, worktree });
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
   expect(await r.desk(gh.github)).toMatchObject({ merged: ["96"], resumed: ["96"], parked: [], errors: [] });
   expect(gh.deletions).toEqual([{ repo: GAME, branch: "node/96", token: "unused" }]);
   expect(gh.calls.indexOf("mergePr")).toBeLessThan(gh.calls.indexOf("deleteBranch"));
   expect(r.events("branch-delete-failed")).toEqual([]);
   expect(readFileSync(sentinel, "utf8")).toBe("local worktree sentinel");
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "close", worktree });
  } finally { r.close(); }
 });

 test.each(["HTTP 500: Internal Server Error", "HTTP 422: Cannot delete protected branch"])("a delete failure (%s) records one reason, leaves the merge done, and starts close", async reason => {
  const r = rig();
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
   gh.github.deleteBranch = async () => { gh.calls.push("deleteBranch"); throw new Error(reason); };
   expect(await r.desk(gh.github)).toMatchObject({ merged: ["96"], resumed: ["96"], parked: [], errors: [] });
   expect(r.events("merged")).toHaveLength(1);
   expect(r.events("branch-delete-failed")).toMatchObject([{ repo: GAME, nodeId: "96", detail: `node/96: ${reason}` }]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "close" });
   await r.desk(gh.github);
   expect(r.events("branch-delete-failed")).toHaveLength(1);
   expect(gh.calls.filter(call => call === "deleteBranch")).toHaveLength(1);
  } finally { r.close(); }
 });

 test.each(["head-moved", "not-mergeable", "error"])("a merge that answers %s never deletes the branch", async status => {
  const r = rig();
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
   gh.github.mergePr = async () => {
    if (status === "error") throw new Error("HTTP 500: merge failed");
    return { status, reason: "merge refused" };
   };
   expect((await r.desk(gh.github)).merged).toEqual([]);
   expect(gh.deletions).toEqual([]);
   expect(r.events("branch-delete-failed")).toEqual([]);
  } finally { r.close(); }
 });
});

describe("node #440 — rebase leaves unpushed work to implement", () => {
 test.each(["at-from", "after-from", "foreign", "missing-head"])("rebase worktree ancestry: %s", async scenario => {
  const r = rig();
  try {
   const { canonical, origin } = await createCanonicalRepo(r.dir);
   const git = async (args: string[], cwd = canonical) => {
    const result = await runCmd("git", args, { cwd, env: { ...process.env, ...GIT_ENV } });
    expect(result.code).toBe(0);
    return result.stdout.trim();
   };
   const base = await git(["rev-parse", "HEAD"]);
   await git(["commit", "--allow-empty", "-m", "old PR head"]);
   const from = await git(["rev-parse", "HEAD"]);
   const head = await git(["commit-tree", `${base}^{tree}`, "-p", base, "-m", "rebased PR head"], scenario === "missing-head" ? origin : canonical);
   if (scenario === "after-from") await git(["commit", "--allow-empty", "-m", "local work"]);
   const here = await git(["rev-parse", "HEAD"]);
   if (scenario === "at-from" || scenario === "after-from") r.journal.recordRebase({ repo: GAME, nodeId: "96", from, to: head, requested: true, note: "confirmed rebase" });
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null, worktree: canonical, verdictSha: head });
   const desk = needsRebaseDesk(r, head);
   const result = await desk.run();
   expect(result.errors).toEqual([]);
   expect(desk.rebases).toEqual(scenario === "at-from" ? [head] : []);
   expect(r.spawned).toEqual(scenario === "at-from" ? [] : ["96"]);
   expect(await git(["rev-parse", "HEAD"])).toBe(here);
   if (scenario === "missing-head") {
    expect(r.events("sweep").some(e => e.detail?.includes("not available locally"))).toBe(true);
    expect(r.events("sweep").some(e => e.detail?.includes("unpushed commits"))).toBe(false);
   }
  } finally { r.close(); }
 });

 for (const localWork of [true, false]) {
  test(`behind PR rebase with unpushed work=${localWork}`, async () => {
   const r = rig();
   try {
    const { canonical } = await createCanonicalRepo(r.dir);
    const git = (args: string[]) => runCmd("git", args, { cwd: canonical, env: { ...process.env, ...GIT_ENV } });
    const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
    if (localWork) {
     writeFileSync(join(canonical, "local.txt"), "unpushed\n");
     expect((await git(["add", "local.txt"])).code).toBe(0);
     expect((await git(["commit", "-m", "local work"])).code).toBe(0);
    }
    const local = (await git(["rev-parse", "HEAD"])).stdout.trim();
    r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null, worktree: canonical, verdictSha: head });
    const desk = needsRebaseDesk(r, head);
    const result = await desk.run();
    expect(result.errors).toEqual([]);
    expect(desk.rebases).toEqual(localWork ? [] : [head]);
    expect(r.journal.listRebases(GAME, "96")).toHaveLength(localWork ? 0 : 1);
    expect(r.spawned).toEqual(localWork ? ["96"] : []);
    if (localWork) {
     expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "review" });
     expect(r.events("sweep").some(e => e.detail?.includes("rebase skipped") && e.detail.includes(local.slice(0, 8)) && e.detail.includes("unpushed"))).toBe(true);
    }
    expect((await git(["rev-parse", "HEAD"])).stdout.trim()).toBe(local);
   } finally { r.close(); }
  });
 }
});

describe("node #104 — ci-only-park-merges-without-lane: a CI-only park merges once CI recovers at the certified head", () => {
 for (const laneHeld of [false, true]) {
  test(`green exact-head CI merges and resumes the close, no worker session (lane held=${laneHeld})`, async () => {
   const r = rig({ probe: true });
   try {
    if (laneHeld) r.journal.upsertWorker({ root: 460, nodeId: "64", repo: GAME, lane: "implement", status: "running", phase: "review" });
    const before = r.journal.spawnsToday();
    const gh = fakeGitHub({ comments: [review(CERTIFIED), probes(CERTIFIED)], ci: GREEN });
    const result = await r.desk(gh.github);
    expect(result).toMatchObject({ merged: ["96"], resumed: ["96"], parked: [], errors: [] });
    expect(gh.merges).toEqual([{ n: 709, sha: CERTIFIED }]);
    expect(r.spawned).toEqual(["96"]);
    expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "close", outcome: null, finishedAt: null });
    expect(r.journal.spawnsToday()).toBe(before);
    if (laneHeld) expect(r.journal.getWorker("64", GAME)?.status).toBe("running");
    expect(r.events("sweep").map((e) => e.detail)).toContainEqual(expect.stringContaining("CI-only park returns to awaiting-merge"));
   } finally { r.close(); }
  });
 }

 test("on a manual map the recovered row returns to awaiting-merge and gets its merge card", async () => {
  const r = rig({ autoMerge: false });
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ cards: ["96"], merged: [], parked: [] });
   expect(gh.merges).toEqual([]);
   expect(r.spawned).toEqual([]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "awaiting-merge", mergeMessageId: "msg-1" });
  } finally { r.close(); }
 });

 const stays: [string, Parameters<typeof fakeGitHub>[0], Parameters<typeof rig>[0]?][] = [
  ["the head moved since certification", { head: MOVED, comments: [review(CERTIFIED)], ci: GREEN }],
  ["CI cancelled again", { comments: [review(CERTIFIED)], ci: [{ id: 8, name: "deploy", status: "completed", conclusion: "cancelled" } as CheckRun] }],
  ["CI failing with its CI fix passes spent", { comments: [review(CERTIFIED), ciFix("c", "d"), ciFix("e", "f")], ci: FAILING }],
  ["CI failing where a CI fix pass found nothing at the head", { comments: [review(CERTIFIED), ciFix(CERTIFIED, CERTIFIED)], ci: FAILING }],
  ["CI rerun still running", { comments: [review(CERTIFIED)], ci: [{ id: 10, name: "deploy", status: "in_progress", conclusion: null } as CheckRun] }],
  ["no review recorded at the head", { comments: [], ci: GREEN }],
  ["the review at the head still has a major", { comments: [review(CERTIFIED, 0, 1)], ci: GREEN }],
  ["no probe certification at the head", { comments: [review(CERTIFIED)], ci: GREEN }, { probe: true }],
 ];
 for (const [why, forge, map] of stays) {
  test(`stays parked, quietly, when ${why}`, async () => {
   const r = rig(map);
   try {
    const gh = fakeGitHub(forge);
    const result = await r.desk(gh.github);
    expect(result).toMatchObject({ cards: [], merged: [], resumed: [], parked: [], pending: [], errors: [] });
    expect(gh.merges).toEqual([]);
    expect(r.spawned).toEqual([]);
    expect(r.posts).toEqual([]);
    expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "parked", outcome: CI_PARK });
    expect(r.journal.spawnsToday()).toBe(0);
    expect(r.events("parked")).toEqual([]);
    expect(r.events("sweep")).toEqual([]);
   } finally { r.close(); }
  });
 }

 for (const autoMerge of [true, false]) test(`a failed label read leaves the row parked and reports the error (autoMerge=${autoMerge})`, async () => {
  const r = rig({ autoMerge });
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
   gh.github.issueLabels = async () => { throw new Error("502 from GitHub"); };
   const result = await r.desk(gh.github);
   expect(result.errors).toEqual(["#96: 502 from GitHub"]);
   expect(gh.merges).toEqual([]);
   expect(r.journal.getWorker("96", GAME)?.status).toBe("parked");
  } finally { r.close(); }
 });

 const otherParks = [
  reviewCapOutcome({ repo: "acme/widgets", blockers: 1, majors: 0, round: 7, pr: 709 }),
  mergeGateFailedOutcome({ check: "probes", reason: "no passing probe run recorded at head aaaaaaaa" }),
  mergeGateFailedOutcome({ check: "review-clean", reason: "no sage verdict recorded for head aaaaaaaa" }),
  mergeGateFailedOutcome({ check: "mergeable", reason: "mergeable=false, state=dirty (conflicts with main)" }),
 ];
 for (const outcome of otherParks) {
  test(`a park for any other reason is untouched: ${outcome.slice(0, 40)}…`, async () => {
   const r = rig();
   try {
    r.journal.updateWorker("96", GAME, { outcome });
    const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
    const result = await r.desk(gh.github);
    expect(result).toMatchObject({ cards: [], merged: [], resumed: [], parked: [], pending: [], errors: [] });
    expect(gh.calls).toEqual(["getPr"]);
    expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "parked", outcome });
   } finally { r.close(); }
  });
 }

 test("a CI park outside the awaiting-merge phase is untouched", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { phase: "review" });
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
   await r.desk(gh.github);
   expect(gh.calls).toEqual(["getPr"]);
   expect(r.journal.getWorker("96", GAME)?.status).toBe("parked");
  } finally { r.close(); }
 });

 test("an awaiting-merge row whose CI fails still parks with the CI outcome", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: [{ id: 8, name: "deploy", status: "completed", conclusion: "cancelled" } as CheckRun] });
   const result = await r.desk(gh.github);
   expect(result.parked).toEqual(["96"]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "parked", outcome: CI_PARK });
  } finally { r.close(); }
 });
});

describe("node #521 — a needs-eye CI-only park whose CI recovers reaches the principal", () => {
 const needsEye = { comments: [review(CERTIFIED)], ci: GREEN, labels: ["ranger:needs-eye"] };

 test("the CI reason becomes the recovered head and the needs-eye hold, and one merge card goes up", async () => {
  const r = rig();
  try {
   const gh = fakeGitHub(needsEye);
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ cards: ["96"], merged: [], resumed: [], parked: [], errors: [] });
   expect(gh.merges).toEqual([]);
   expect(r.spawned).toEqual([]);
   expect(r.posts).toHaveLength(1);
   expect(r.posts[0]).toContain("ranger:needs-eye");
   expect(r.journal.getWorker("96", GAME)).toMatchObject({
    status: "parked", mergeMessageId: "msg-1", outcome: needsEyeCiRecoveredOutcome({ head: CERTIFIED }),
   });
   expect(r.events("sweep").map((e) => e.detail)).toContainEqual(expect.stringContaining(`CI recovered at ${CERTIFIED.slice(0, 8)}`));
   expect(r.events("parked")).toEqual([]);
  } finally { r.close(); }
 });

 test("later ticks neither rewrite the row nor repost the card", async () => {
  const r = rig();
  try {
   const gh = fakeGitHub(needsEye);
   await r.desk(gh.github);
   const sweeps = r.events("sweep").length;
   expect(await r.desk(gh.github)).toMatchObject({ cards: [], merged: [], parked: [], errors: [] });
   expect(r.posts).toHaveLength(1);
   expect(r.events("sweep")).toHaveLength(sweeps);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "parked", mergeMessageId: "msg-1", outcome: needsEyeCiRecoveredOutcome({ head: CERTIFIED }) });
  } finally { r.close(); }
 });

 test("a manual map gets the card and the merge-by-hand instruction too", async () => {
  const r = rig({ autoMerge: false });
  try {
   const gh = fakeGitHub(needsEye);
   expect(await r.desk(gh.github)).toMatchObject({ cards: ["96"], merged: [], resumed: [] });
   expect(gh.merges).toEqual([]);
   expect(r.posts[0]).toContain("Merge it by hand (squash)");
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "parked", mergeMessageId: "msg-1" });
  } finally { r.close(); }
 });

 test("the recovered row still closes once the principal merges it by hand", async () => {
  const r = rig();
  try {
   await r.desk(fakeGitHub(needsEye).github);
   expect(await r.desk(fakeGitHub({ ...needsEye, merged: true }).github)).toMatchObject({ resumed: ["96"] });
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "close" });
  } finally { r.close(); }
 });

 test("a needs-eye CI park whose gate does not pass at the head stays parked and quiet", async () => {
  const r = rig();
  try {
   const gh = fakeGitHub({ comments: [], ci: GREEN, labels: ["ranger:needs-eye"] });
   expect(await r.desk(gh.github)).toMatchObject({ cards: [], merged: [], parked: [], errors: [] });
   expect(r.posts).toEqual([]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "parked", outcome: CI_PARK });
  } finally { r.close(); }
 });
});

describe("node #521 — a recovered needs-eye park that stops passing loses the claim and its card", () => {
 const needsEye = { comments: [review(CERTIFIED)], ci: GREEN, labels: ["ranger:needs-eye"] };
 const red = (comments: IssueComment[]) => fakeGitHub({ comments, ci: FAILING, labels: ["ranger:needs-eye"] });

 test("a red CI with the fix budget spent replaces the recovered claim and withdraws the card", async () => {
  const r = rig();
  try {
   await r.desk(fakeGitHub(needsEye).github);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ mergeMessageId: "msg-1", outcome: needsEyeCiRecoveredOutcome({ head: CERTIFIED }) });
   const gh = red([review(CERTIFIED), ciFix("c", "d"), ciFix("e", "f")]);
   expect(await r.desk(gh.github)).toMatchObject({ cards: [], merged: [], resumed: [], parked: ["96"], errors: [] });
   expect(r.posts).toHaveLength(2);
   expect(r.posts[1]).toContain("merge card withdrawn");
   expect(r.posts[1]).toContain("CI failed: build=failure");
   expect(r.journal.getWorker("96", GAME)).toMatchObject({
    status: "parked",
    mergeMessageId: null,
    outcome: ciNotSentBackOutcome({ reason: "CI failed: build=failure", head: CERTIFIED, spent: 2 }),
   });
   expect(gh.calls).not.toContain("mergePr");
  } finally { r.close(); }
 });

 test("a red again after the one rerun also takes the claim and the card down", async () => {
  const r = rig();
  try {
   await r.desk(fakeGitHub(needsEye).github);
   const already: IssueComment = { id: 42, author: BOT, body: ciRerunMarker({ sha: CERTIFIED, jobs: ["build"] }) };
   const gh = red([review(CERTIFIED), ciFix(CERTIFIED, CERTIFIED), already]);
   expect(await r.desk(gh.github)).toMatchObject({ parked: ["96"], errors: [] });
   expect(r.journal.getWorker("96", GAME)).toMatchObject({
    mergeMessageId: null,
    outcome: ciNotSentBackOutcome({ reason: "CI failed: build=failure", head: CERTIFIED, reran: true }),
   });
  } finally { r.close(); }
 });

 test("a head the review no longer covers parks the row on that check, with the card down", async () => {
  const r = rig();
  try {
   await r.desk(fakeGitHub(needsEye).github);
   const gh = fakeGitHub({ head: MOVED, comments: [review(CERTIFIED)], ci: GREEN, labels: ["ranger:needs-eye"] });
   expect(await r.desk(gh.github)).toMatchObject({ cards: [], parked: ["96"], errors: [] });
   expect(r.posts[1]).toContain("resume it when you want it reworked");
   expect(r.journal.getWorker("96", GAME)?.outcome).toBe(mergeGateFailedOutcome({ check: "review-clean", reason: `no sage verdict recorded for head ${MOVED.slice(0, 8)}` }));
  } finally { r.close(); }
 });

 test("a review that gained a blocking finding parks the row on it, with the card down", async () => {
  const r = rig();
  try {
   await r.desk(fakeGitHub(needsEye).github);
   const gh = fakeGitHub({ comments: [review(CERTIFIED, 0, 1)], ci: GREEN, labels: ["ranger:needs-eye"] });
   expect(await r.desk(gh.github)).toMatchObject({ cards: [], parked: ["96"], errors: [] });
   expect(r.posts).toHaveLength(2);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({
    status: "parked", mergeMessageId: null, outcome: `sage round 3 at ${CERTIFIED.slice(0, 8)} has 0 blocker(s) and 1 major(s) to rework`,
   });
  } finally { r.close(); }
 });

 test("the claim returns with one new card once the gate passes again", async () => {
  const r = rig();
  try {
   await r.desk(fakeGitHub(needsEye).github);
   await r.desk(red([review(CERTIFIED), ciFix(CERTIFIED, CERTIFIED)]).github);
   expect(r.journal.getWorker("96", GAME)?.mergeMessageId).toBeNull();
   expect(await r.desk(fakeGitHub(needsEye).github)).toMatchObject({ cards: ["96"], errors: [] });
   expect(r.posts).toHaveLength(3);
   expect(r.posts[2]).toContain("merge needed");
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ mergeMessageId: "msg-3", outcome: needsEyeCiRecoveredOutcome({ head: CERTIFIED }) });
  } finally { r.close(); }
 });

 test("a declined change takes the recovered card down too", async () => {
  const r = rig();
  try {
   await r.desk(fakeGitHub(needsEye).github);
   const gh = fakeGitHub({ ...needsEye, state: "closed" });
   expect(await r.desk(gh.github)).toMatchObject({ cards: [], merged: [], parked: ["96"], errors: [] });
   expect(r.posts).toHaveLength(2);
   expect(r.posts[1]).toContain("merge card withdrawn");
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ mergeMessageId: null });
   expect(r.journal.getWorker("96", GAME)?.outcome).toContain("was closed without merging");
  } finally { r.close(); }
 });

 test("the one rerun asked at a red head takes the claim and the card down before ranger waits on it", async () => {
  const r = rig();
  try {
   await r.desk(fakeGitHub(needsEye).github);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ mergeMessageId: "msg-1", outcome: needsEyeCiRecoveredOutcome({ head: CERTIFIED }) });
   const gh = red([review(CERTIFIED), ciFix(CERTIFIED, CERTIFIED)]);
   const reruns: number[] = [];
   const posted: string[] = [];
   gh.github.rerunFailedJobs = async (_repo, runs) => { reruns.push(...runs.map((run) => run.id)); return runs.length; };
   gh.github.postComment = async (_repo, _n, body) => { posted.push(body); return posted.length; };
   expect(await r.desk(gh.github)).toMatchObject({ cards: [], merged: [], resumed: [], parked: ["96"], errors: [] });
   expect(reruns).toEqual([9]);
   expect(posted).toHaveLength(1);
   expect(r.posts).toHaveLength(2);
   expect(r.posts[1]).toContain("merge card withdrawn");
   expect(r.posts[1]).toContain("CI failed: build=failure");
   expect(r.journal.getWorker("96", GAME)).toMatchObject({
    status: "parked",
    mergeMessageId: null,
    outcome: ciNotSentBackOutcome({ reason: "CI failed: build=failure", head: CERTIFIED, waiting: true }),
   });
   const running: CheckRun[] = [{ id: 10, name: "build", status: "in_progress", conclusion: null }];
   const record: IssueComment = { id: 41, author: BOT, body: posted[0] };
   const waiting = fakeGitHub({ comments: [review(CERTIFIED), ciFix(CERTIFIED, CERTIFIED), record], ci: running, labels: ["ranger:needs-eye"] });
   expect(await r.desk(waiting.github)).toMatchObject({ cards: [], merged: [], parked: [], errors: [] });
   expect(r.posts).toHaveLength(2);
   expect(r.journal.getWorker("96", GAME)?.outcome).toContain("waits on it");
   expect(await r.desk(fakeGitHub(needsEye).github)).toMatchObject({ cards: ["96"], errors: [] });
   expect(r.posts).toHaveLength(3);
   expect(r.posts[2]).toContain("merge needed");
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ mergeMessageId: "msg-3", outcome: needsEyeCiRecoveredOutcome({ head: CERTIFIED }) });
  } finally { r.close(); }
 });

 test("a later tick at the same red stays quiet (one withdrawal, no reparking card per tick)", async () => {
  const r = rig();
  try {
   await r.desk(fakeGitHub(needsEye).github);
   const gh = red([review(CERTIFIED), ciFix("c", "d"), ciFix("e", "f")]);
   await r.desk(gh.github);
   const posts = r.posts.length;
   expect(await r.desk(gh.github)).toMatchObject({ cards: [], parked: [], errors: [] });
   expect(r.posts).toHaveLength(posts);
  } finally { r.close(); }
 });
});

describe("node #521 — a red CI a CI fix pass found nothing in gets one rerun before the park", () => {
 const foundNothing = () => [review(CERTIFIED), ciFix(CERTIFIED, CERTIFIED)];
 const withRerun = (comments: IssueComment[], ci: CheckRun[] = FAILING) => {
  const gh = fakeGitHub({ comments, ci });
  const reruns: number[] = [];
  const posted: string[] = [];
  gh.github.rerunFailedJobs = async (_repo, runs) => { reruns.push(...runs.map((run) => run.id)); return runs.length; };
  gh.github.postComment = async (_repo, _n, body) => { posted.push(body); return posted.length; };
  return { gh, reruns, posted };
 };

 test("an awaiting-merge row waits on the rerun instead of parking, and the record lands on the PR", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
   const { gh, reruns, posted } = withRerun(foundNothing());
   expect(await r.desk(gh.github)).toMatchObject({ parked: [], resumed: [], errors: [] });
   expect(reruns).toEqual([9]);
   expect(posted).toHaveLength(1);
   expect(posted[0]).toContain(`<!-- ranger:ci-rerun sha=${CERTIFIED} -->`);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "awaiting-merge", outcome: null });
   expect(r.events("sweep").map((e) => e.detail)).toContainEqual(expect.stringContaining("rerun 1 failed job(s) once"));
  } finally { r.close(); }
 });

 test("the rerun shows as running, and a red again at the same head parks, naming the rerun", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
   const first = withRerun(foundNothing());
   await r.desk(first.gh.github);
   const record: IssueComment = { id: 41, author: BOT, body: first.posted[0] };
   const running: CheckRun[] = [{ id: 10, name: "build", status: "in_progress", conclusion: null }];
   const rerunInFlight = withRerun([...foundNothing(), record], running);
   expect(await r.desk(rerunInFlight.gh.github)).toMatchObject({ pending: ["96"], parked: [] });
   expect(rerunInFlight.reruns).toEqual([]);
   const red = withRerun([...foundNothing(), record]);
   expect(await r.desk(red.gh.github)).toMatchObject({ parked: ["96"], resumed: [] });
   expect(red.reruns).toEqual([]);
   expect(red.posted).toEqual([]);
   expect(r.journal.getWorker("96", GAME)?.outcome).toBe(ciNotSentBackOutcome({ reason: "CI failed: build=failure", head: CERTIFIED, reran: true }));
  } finally { r.close(); }
 });

 test("a CI-only park at that head reruns too, and stays parked", async () => {
  const r = rig();
  try {
   const { gh, reruns, posted } = withRerun(foundNothing());
   expect(await r.desk(gh.github)).toMatchObject({ parked: [], resumed: [], errors: [] });
   expect(reruns).toEqual([9]);
   expect(posted).toHaveLength(1);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "parked", outcome: CI_PARK });
  } finally { r.close(); }
 });

 test("a forge that cannot rerun a job parks the head as today", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
   expect(await r.desk(fakeGitHub({ comments: foundNothing(), ci: FAILING }).github)).toMatchObject({ parked: ["96"] });
   expect(r.journal.getWorker("96", GAME)?.outcome).toBe(ciNotSentBackOutcome({ reason: "CI failed: build=failure", head: CERTIFIED }));
  } finally { r.close(); }
 });

 test("a rerun the forge refuses parks the head and records the refusal", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
   const { gh, posted } = withRerun(foundNothing());
   gh.github.rerunFailedJobs = async () => { throw new Error("HTTP 403: Resource not accessible by integration"); };
   expect(await r.desk(gh.github)).toMatchObject({ parked: ["96"] });
   expect(posted).toEqual([]);
   expect(r.events("sweep").map((e) => e.detail)).toContainEqual(expect.stringContaining("the one rerun of the failed jobs"));
  } finally { r.close(); }
 });
});

describe("a red CI a worker may fix goes back to run-node (soma #795/#796)", () => {
 test("a CI-only park whose CI fails at the head goes back to run-node, its park outcome cleared", async () => {
  const r = rig();
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: FAILING });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ resumed: ["96"], parked: [], merged: [], errors: [] });
   expect(r.spawned).toEqual(["96"]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "review", outcome: null, finishedAt: null });
   expect(r.events("sweep").map((e) => e.detail)).toContainEqual(expect.stringContaining(`CI is red at ${CERTIFIED.slice(0, 8)} (CI failed: build=failure) — run-node resumes`));
  } finally { r.close(); }
 });

 test("an awaiting-merge row whose CI fails goes back to run-node, its merge card withdrawn first", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null, mergeMessageId: "card-1" });
   const gh = fakeGitHub({ comments: [review(CERTIFIED), ciFix("c", "d")], ci: FAILING });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ resumed: ["96"], parked: [] });
   expect(r.posts[0]).toContain("merge card withdrawn");
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "review", mergeMessageId: null });
  } finally { r.close(); }
 });

 test("a send-back for CI waits for a held implement lane", async () => {
  const r = rig();
  try {
   r.journal.upsertWorker({ root: 460, nodeId: "64", repo: GAME, lane: "implement", status: "running", phase: "review" });
   const result = await r.desk(fakeGitHub({ comments: [review(CERTIFIED)], ci: FAILING }).github);
   expect(result).toMatchObject({ resumed: [], pending: ["96"] });
   expect(r.spawned).toEqual([]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "parked", outcome: CI_PARK });
  } finally { r.close(); }
 });

 test("an unpushed CI fix (its marker answers the live head) does not use the budget", async () => {
  const r = rig();
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED), ciFix("c", "d"), ciFix("e", CERTIFIED)], ci: FAILING });
   expect((await r.desk(gh.github)).resumed).toEqual(["96"]);
  } finally { r.close(); }
 });

 for (const [why, comments, outcome] of [
  ["its CI fix passes are spent", [review(CERTIFIED), ciFix("c", "d"), ciFix("e", "f")], ciNotSentBackOutcome({ reason: "CI failed: build=failure", head: CERTIFIED, spent: 2 })],
  ["a CI fix pass at the head found nothing", [review(CERTIFIED), ciFix(CERTIFIED, CERTIFIED)], ciNotSentBackOutcome({ reason: "CI failed: build=failure", head: CERTIFIED })],
 ] as const) {
  test(`an awaiting-merge row whose CI fails parks on CI when ${why}, and stays a CI-only park`, async () => {
   const r = rig();
   try {
    r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
    const result = await r.desk(fakeGitHub({ comments: [...comments], ci: FAILING }).github);
    expect(result).toMatchObject({ parked: ["96"], resumed: [] });
    expect(r.spawned).toEqual([]);
    expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "parked", outcome });
    expect(outcome).toMatch(CI_FAILED_PARK_OUTCOME);
    // A rerun that turns CI green moves it on, as any CI-only park.
    const green = await r.desk(fakeGitHub({ comments: [...comments], ci: GREEN }).github);
    expect(green.merged).toEqual(["96"]);
   } finally { r.close(); }
  });
 }

 test("a desk with no spawn (the dashboard's) parks a failing awaiting-merge row as before", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
   const result = await runMergeDesk({
    config: r.config, journal: r.journal, map: r.config.maps[0], token: "unused", botIdentity: BOT,
    github: fakeGitHub({ comments: [review(CERTIFIED)], ci: FAILING }).github, post: async () => "msg",
   });
   expect(result.parked).toEqual(["96"]);
   expect(r.journal.getWorker("96", GAME)?.outcome).toBe(mergeGateFailedOutcome({ check: "ci-green", reason: "CI failed: build=failure" }));
  } finally { r.close(); }
 });
});

describe("node #128 — the squash commit message is guarded at merge time", () => {
 test("a PR retitled with a closing keyword parks instead of merging, the offending text quoted", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN, title: "Repair the deploy step, fixes acme/seelite#96" });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ merged: [], parked: ["96"], errors: [] });
   expect(gh.calls).not.toContain("mergePr");
   const outcome = r.journal.getWorker("96", GAME)?.outcome ?? "";
   expect(outcome).toContain('the squash commit message carries a GitHub closing keyword ("fixes acme/seelite#96")');
   expect(outcome).not.toMatch(CI_FAILED_PARK_OUTCOME);
  } finally { r.close(); }
 });
 test("a description edited after ready to carry a closing keyword parks instead of merging", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN, body: "Draft by ranger.\n\nCloses #96" });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ merged: [], parked: ["96"], errors: [] });
   expect(gh.calls).not.toContain("mergePr");
   const outcome = r.journal.getWorker("96", GAME)?.outcome ?? "";
   expect(outcome).toContain('the PR #');
   expect(outcome).toContain('description carries a GitHub closing keyword ("Closes #96")');
  } finally { r.close(); }
 });
});

describe("node #106 — newest-same-head-review-wins: the desk reads the newest review at the head", () => {
 const SET_ASIDE = `sage round 12 (0 blocker(s), 1 major(s)) at ${CERTIFIED.slice(0, 8)} superseded by the clean round 13 at the same head (no code change between them)`;
 test("a CI-only park whose round 12 had a major and round 13 is clean goes ready on round 13, auto-merge held for the principal", async () => {
  const r = rig();
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED, 0, 1, 12), review(CERTIFIED, 0, 0, 13)], ci: GREEN });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ cards: ["96"], merged: [], parked: [], errors: [] });
   expect(gh.merges).toEqual([]);
   expect(r.spawned).toEqual([]);
   expect(r.journal.getWorker("96", GAME)?.status).toBe("awaiting-merge");
   // The set-aside major is named on the card, before any merge.
   expect(r.posts).toHaveLength(1);
   expect(r.posts[0]).toContain(`Note: ${SET_ASIDE}; the reviewer may have missed it, check before you merge. Auto-merge is held on this head for that reason.`);
   expect(r.posts[0]).toContain("it does not merge this one itself");
   expect(r.events("merge-card").map((e) => e.detail)).toContainEqual(expect.stringContaining(SET_ASIDE));
   expect(r.events("merged")).toEqual([]);
  } finally { r.close(); }
 });

 test("on a manual map the merge card names the major the clean round set aside", async () => {
  const r = rig({ autoMerge: false });
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED, 0, 1, 12), review(CERTIFIED, 0, 0, 13)], ci: GREEN });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ cards: ["96"], merged: [] });
   expect(r.posts).toHaveLength(1);
   expect(r.posts[0]).toContain(`Note: ${SET_ASIDE}; the reviewer may have missed it, check before you merge.`);
   expect(r.posts[0]).not.toContain("Auto-merge is held");
   expect(r.posts[0]).toContain("it never merges itself");
   expect(r.events("merge-card").map((e) => e.detail)).toContainEqual(expect.stringContaining(SET_ASIDE));
  } finally { r.close(); }
 });

 test("ranger#357: a head whose last round settled a major goes on a card, auto-merge held, follow-up filing promised after merge", async () => {
  const r = rig();
  try {
   const settled: IssueComment = { id: 30, author: BOT, body: `<!-- ranger:review round=6 sha=${CERTIFIED} blockers=0 majors=1 nits=0 settled=1 -->` };
   const gh = fakeGitHub({ comments: [settled], ci: GREEN });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ cards: ["96"], merged: [], parked: [], errors: [] });
   expect(gh.merges).toEqual([]);
   expect(r.posts).toHaveLength(1);
   expect(r.posts[0]).toContain("sage round 6 settled 1 major(s) outside what the head added since the last clean round");
   expect(r.posts[0]).toContain("Auto-merge is held on this head for that reason.");
   expect(r.posts[0]).toContain("no blocker or major that gates");
   expect(r.posts[0]).toContain("file propose follow-up nodes after merge and name them on this card");
  } finally { r.close(); }
 });

 test("a merge on a single clean round carries no superseded note", async () => {
  const r = rig();
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED, 0, 0, 13)], ci: GREEN });
   expect((await r.desk(gh.github)).merged).toEqual(["96"]);
   expect(r.posts.join("\n")).not.toContain("superseded");
   expect(r.events("merged").map((e) => e.detail).join("\n")).not.toContain("superseded");
  } finally { r.close(); }
 });

 test("a CI-only park whose newest round at the head has a major stays parked", async () => {
  const r = rig();
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED, 0, 0, 12), review(CERTIFIED, 0, 1, 13)], ci: GREEN });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ cards: [], merged: [], resumed: [], parked: [] });
   expect(gh.merges).toEqual([]);
   expect(r.spawned).toEqual([]);
   expect(r.journal.getWorker("96", GAME)?.status).toBe("parked");
  } finally { r.close(); }
 });

 for (const [why, newestMajors, sentBack] of [
  ["is not sent back when round 13 cleared round 12's major (a card, auto-merge held)", 0, false],
  ["is still sent back when round 13 has a major", 1, true],
 ] as const) {
  test(`an awaiting-merge row ${why}`, async () => {
   const r = rig();
   try {
    r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
    const gh = fakeGitHub({ comments: [review(CERTIFIED, 0, 1 - newestMajors, 12), review(CERTIFIED, 0, newestMajors, 13)], ci: GREEN });
    const result = await r.desk(gh.github);
    // A send-back spawns the rework run; a set-aside major holds the merge
    // for the principal's card, with no run spawned.
    expect(result.merged).toEqual([]);
    expect(gh.merges).toEqual([]);
    expect(result.cards).toEqual(sentBack ? [] : ["96"]);
    expect(r.spawned).toEqual(sentBack ? ["96"] : []);
    expect(r.journal.getWorker("96", GAME)?.status).toBe(sentBack ? "running" : "awaiting-merge");
    if (sentBack) expect(r.journal.getWorker("96", GAME)?.phase).toBe("review");
   } finally { r.close(); }
  });
 }
});

describe("node #346 — an autoMerge map merges a gate-passed row whose merge card went up while the map was off", () => {
 const carded = (r: ReturnType<typeof rig>) => r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null, mergeMessageId: "card-1" });

 test("a carded row on an autoMerge map is squash-merged at the gated head and its close starts", async () => {
  const r = rig();
  try {
   carded(r);
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ merged: ["96"], resumed: ["96"], parked: [], errors: [] });
   expect(gh.merges).toEqual([{ n: 709, sha: CERTIFIED }]);
   expect(r.posts).toHaveLength(1);
   expect(r.posts[0]).toContain("merged");
   expect(r.spawned).toEqual(["96"]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "close" });
  } finally { r.close(); }
 });

 test("a carded row held by ranger:needs-eye on an autoMerge map neither merges nor posts a second card", async () => {
  const r = rig();
  try {
   carded(r);
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN, labels: ["ranger:needs-eye"] });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ merged: [], cards: [], parked: [] });
   expect(gh.merges).toEqual([]);
   expect(r.posts).toEqual([]);
  } finally { r.close(); }
 });

 test("a carded row on a manual map posts no second card and does not merge", async () => {
  const r = rig({ autoMerge: false });
  try {
   carded(r);
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
   const result = await r.desk(gh.github);
   expect(result).toMatchObject({ merged: [], cards: [], parked: [] });
   expect(gh.merges).toEqual([]);
   expect(r.posts).toEqual([]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "awaiting-merge", mergeMessageId: "card-1" });
  } finally { r.close(); }
 });

 test("a carded row on an autoMerge map whose gate fails does not merge", async () => {
  const r = rig();
  try {
   carded(r);
   const gh = fakeGitHub({ comments: [review(CERTIFIED, 1)], ci: GREEN });
   const result = await r.desk(gh.github);
   expect(result.merged).toEqual([]);
   expect(gh.merges).toEqual([]);
   expect(r.journal.getWorker("96", GAME)?.status).not.toBe("awaiting-merge");
  } finally { r.close(); }
 });
});

describe("one merge, one close: two desk passes on the same merged PR", () => {
 test("a merged PR spawns its close", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
   const gh = fakeGitHub({ comments: [], ci: GREEN, merged: true });
   await r.desk(gh.github);
   expect(r.spawned).toEqual(["96"]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "close" });
  } finally { r.close(); }
 });

 test("a close another pass started while this one read the PR is not spawned again", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
   // The other pass (the tick's, or the dashboard's merge-desk) wins the race.
   const gh = fakeGitHub({
    comments: [], ci: GREEN, merged: true,
    onGetPr: () => r.journal.updateWorker("96", GAME, { status: "running", phase: "close", pid: 999 }),
   });
   const result = await r.desk(gh.github);
   expect(r.spawned).toEqual([]);
   expect(result.errors).toEqual([]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "close", pid: 999 });
  } finally { r.close(); }
 });
});

describe("mergeGateNow — the desk's gate, for a dashboard merge", () => {
 test("unknown merge state parks an auto-merge row without merging", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
   const getPr = gh.github.getPr;
   gh.github.getPr = async (...args) => ({ ...await getPr(...args), mergeState: "unknown" });
   expect(await r.desk(gh.github)).toMatchObject({ parked: ["96"], merged: [], errors: [] });
   expect(gh.merges).toEqual([]);
   expect(r.spawned).toEqual([]);
   expect(r.journal.getWorker("96", GAME)?.outcome).toContain("merge state is unknown");
  } finally { r.close(); }
 });

 test("passes at the head with a clean review, a passing probe run and green CI", async () => {
  const r = rig({ probe: true });
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED), probes(CERTIFIED)], ci: GREEN });
   expect(await mergeGateNow(gh.github, r.config.maps[0], 709, "t", BOT)).toMatchObject({ status: "pass", headSha: CERTIFIED });
   expect(gh.merges).toEqual([]);
  } finally { r.close(); }
 });

 for (const [why, comments, check] of [
  ["a major at the head", [review(CERTIFIED, 0, 1), probes(CERTIFIED)], "review-clean"],
  ["the review read an earlier head", [review(MOVED), probes(CERTIFIED)], "review-clean"],
  ["no passing probe run at the head", [review(CERTIFIED)], "probes"],
 ] as const) {
  test(`holds it: ${why}`, async () => {
   const r = rig({ probe: true });
   try {
    const gh = fakeGitHub({ comments: [...comments], ci: GREEN });
    expect(await mergeGateNow(gh.github, r.config.maps[0], 709, "t", BOT)).toMatchObject({ status: "fail", check });
   } finally { r.close(); }
  });
 }
});

describe("an operator's sage review recorded as ranger's round", () => {
 const sageOutput = (sha: string, majors = 0) => [
  "## Sage code review — approved", "", "No findings. Sage approves.", "", "<!-- sage:reviewed-commit:" + sha + " -->", "",
  "```json", JSON.stringify({ verdict: majors === 0 ? "approved" : "changes-requested", summary: "s", commit_id: sha, findings: { blockers: 0, majors, nits: 1 } }), "```",
 ].join("\n");
 function recording(head: string, comments: IssueComment[]) {
  const gh = fakeGitHub({ head, comments, ci: GREEN });
  const posted: string[] = [];
  gh.github.postComment = async (_repo, _n, body) => { posted.push(body); comments.push({ id: 100 + posted.length, author: BOT, body }); return 100 + posted.length; };
  return { gh, posted };
 }

 test("a review read at the live head becomes the next round, and the gate passes there", async () => {
  const r = rig();
  try {
   const comments = [review(MOVED, 0, 0, 3)];
   const { gh, posted } = recording(CERTIFIED, comments);
   expect(await mergeGateNow(gh.github, r.config.maps[0], 709, "t", BOT)).toMatchObject({ status: "fail", check: "review-clean" });
   const outcome = await recordOperatorReview({ github: gh.github, journal: r.journal, map: r.config.maps[0], nodeId: "96", prNumber: 709, sageOutput: sageOutput(CERTIFIED), token: "t", botIdentity: BOT });
   expect(outcome).toEqual({ recorded: { round: 4, sha: CERTIFIED, blockers: 0, majors: 0 } });
   expect(posted).toHaveLength(1);
   expect(posted[0]).toStartWith(`<!-- ranger:review round=4 sha=${CERTIFIED} blockers=0 majors=0 nits=1`);
   expect(await mergeGateNow(gh.github, r.config.maps[0], 709, "t", BOT)).toMatchObject({ status: "pass", headSha: CERTIFIED });
   expect(r.events("reviewed").at(-1)?.detail).toBe(`round 4 @ ${CERTIFIED.slice(0, 8)}: approved, 0 blocker(s), 0 major(s), attested by the operator from sage's verdict block`);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ reviewRound: 4, verdictSha: CERTIFIED, verdictBlockers: 0 });
  } finally { r.close(); }
 });

 test("a recorded major still holds the gate", async () => {
  const r = rig();
  try {
   const { gh } = recording(CERTIFIED, []);
   expect(await recordOperatorReview({ github: gh.github, journal: r.journal, map: r.config.maps[0], nodeId: "96", prNumber: 709, sageOutput: sageOutput(CERTIFIED, 1), token: "t", botIdentity: BOT }))
    .toEqual({ recorded: { round: 1, sha: CERTIFIED, blockers: 0, majors: 1 } });
   expect(await mergeGateNow(gh.github, r.config.maps[0], 709, "t", BOT)).toMatchObject({ status: "fail", check: "review-clean" });
  } finally { r.close(); }
 });

 for (const [why, output, refusal] of [
  ["sage read another head", sageOutput(MOVED), `sage read ${MOVED.slice(0, 8)}, but PR #709's live head is ${CERTIFIED.slice(0, 8)}`],
  ["the output has no verdict block", "## Sage code review — approved", "no ```json verdict block"],
 ] as const) {
  test(`refuses and posts nothing: ${why}`, async () => {
   const r = rig();
   try {
    const { gh, posted } = recording(CERTIFIED, []);
    const outcome = await recordOperatorReview({ github: gh.github, journal: r.journal, map: r.config.maps[0], nodeId: "96", prNumber: 709, sageOutput: output, token: "t", botIdentity: BOT });
    expect("refused" in outcome ? outcome.refused : "").toContain(refusal);
    expect(posted).toEqual([]);
    expect(r.events("reviewed")).toEqual([]);
   } finally { r.close(); }
  });
 }
});

describe("a refused close is not re-run by the desk (2026-10-13: soma #795 and #796, reflex #35)", () => {
 for (const [why, outcome, rerun] of [
  ["a probe outside the probe tree", "close refused after merge: Close refused.\n\n4 of 6 declared probe(s) name a path outside the probe tree.", false],
  ["a probe that ran and failed", "close refused after merge: probe command:bun test|/repo|900|0 on node 796 ran and failed", false],
  ["a failed probe whose output names a network error", "close refused after merge: probe command:bun test|/repo|900|0 on node 796 ran and failed: exit 1: (fail) gh: error connecting to api.github.com", false],
  ["opaque gh text", "close refused after merge: gh api GET repos/acme/seelite/issues/96 failed (exit 1): error connecting to api.github.com", false],
 ] as const) {
  test(`${why}: ${rerun ? "re-run on the merge" : "stays parked, its PR not even read"}`, async () => {
   const r = rig();
   try {
    r.journal.updateWorker("96", GAME, { status: "parked", phase: "close", outcome });
    const gh = fakeGitHub({ comments: [], ci: GREEN, merged: true });
    await r.desk(gh.github);
    expect(r.spawned).toEqual(rerun ? ["96"] : []);
    if (!rerun) expect(gh.calls).toEqual([]);
   } finally { r.close(); }
  });
 }

 test("a review-cap park whose PR the principal merged still gets its close", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "parked", phase: "review", outcome: reviewCapOutcome({ repo: GAME, blockers: 1, majors: 0, round: 2, pr: 709 }) });
   const gh = fakeGitHub({ comments: [], ci: GREEN, merged: true });
   await r.desk(gh.github);
   expect(r.spawned).toEqual(["96"]);
  } finally { r.close(); }
 });
});

describe("a ready head no CI ran on (2026-10-13: reflex #43)", () => {
 const ready = () => {
  const r = rig({ autoMerge: false });
  r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
  return r;
 };
 const steps = (r: ReturnType<typeof rig>) => r.journal.listCiAbsent(GAME, "96").map((s) => s.step).reverse();
 const later = (min: number) => setSystemTime(new Date(Date.now() + min * 60_000));

 test("seen, then sent back for a base merge pass once the grace is over, then surfaced once", async () => {
  const r = ready();
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: [] });
   expect(await r.desk(gh.github)).toMatchObject({ pending: ["96"], resumed: [] });
   expect(steps(r)).toEqual(["seen"]);
   await r.desk(gh.github);
   expect(r.spawned).toEqual([]);
   expect(steps(r)).toEqual(["seen"]);

   later(r.config.workers.noCiGraceMin + 1);
   expect(await r.desk(gh.github)).toMatchObject({ resumed: ["96"] });
   expect(r.spawned).toEqual(["96"]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "review" });
   expect(steps(r)).toEqual(["seen", "sent-back"]);

   // Run-node merged nothing (level with its base): the same head is ready again.
   r.journal.updateWorker("96", GAME, { status: "awaiting-merge", phase: "awaiting-merge", pid: null });
   await r.desk(gh.github);
   expect(r.spawned).toEqual(["96"]);
   expect(steps(r)).toEqual(["seen", "sent-back", "surfaced"]);
   expect(r.posts).toHaveLength(1);
   expect(r.posts[0]).toContain("no CI");
   await r.desk(gh.github);
   expect(r.posts).toHaveLength(1);
   expect(r.spawned).toEqual(["96"]);
  } finally { setSystemTime(); r.close(); }
 });

 test("a head whose CI is merely running is not sent back", async () => {
  const r = ready();
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: [{ id: 3, name: "test", status: "in_progress", conclusion: null } as CheckRun] });
   later(r.config.workers.noCiGraceMin + 1);
   await r.desk(gh.github);
   expect(r.spawned).toEqual([]);
   expect(steps(r)).toEqual([]);
  } finally { setSystemTime(); r.close(); }
 });

 test("the send-back waits for a held lane and is recorded only once it spawns", async () => {
  const r = ready();
  try {
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: [] });
   await r.desk(gh.github);
   r.journal.upsertWorker({ root: 460, nodeId: "64", repo: GAME, lane: "implement", status: "running", phase: "review" });
   later(r.config.workers.noCiGraceMin + 1);
   await r.desk(gh.github);
   expect(r.spawned).toEqual([]);
   expect(steps(r)).toEqual(["seen"]);
  } finally { setSystemTime(); r.close(); }
 });
});

describe("a failed row whose PR the principal merged gets its close (2026-10-13: myelin #324)", () => {
 test("merged: the close is spawned", async () => {
  const r = rig();
  try {
   r.journal.updateWorker("96", GAME, { status: "failed", phase: "review", outcome: "tests (bun test) failed after the worker (exit 1)" });
   const gh = fakeGitHub({ comments: [], ci: GREEN, merged: true });
   await r.desk(gh.github);
   expect(r.spawned).toEqual(["96"]);
   expect(r.journal.getWorker("96", GAME)).toMatchObject({ status: "running", phase: "close" });
  } finally { r.close(); }
 });

 test("still open: left failed, with no card, park or send-back", async () => {
  const r = rig({ autoMerge: false });
  try {
   r.journal.updateWorker("96", GAME, { status: "failed", phase: "review", outcome: "worker exited 1" });
   const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
   expect(await r.desk(gh.github)).toMatchObject({ cards: [], merged: [], resumed: [], parked: [], pending: [], errors: [] });
   expect(r.spawned).toEqual([]);
   expect(r.posts).toEqual([]);
   expect(gh.calls).toEqual(["getPr"]);
   expect(r.journal.getWorker("96", GAME)?.status).toBe("failed");
  } finally { r.close(); }
 });

 test("a failed close with opaque transport text requires an explicit decision", async () => {
  for (const [outcome, rerun] of [["close after merge: soma graph close refused", false], ["read ECONNRESET", false]] as const) {
   const r = rig();
   try {
    r.journal.updateWorker("96", GAME, { status: "failed", phase: "close", outcome });
    await r.desk(fakeGitHub({ comments: [], ci: GREEN, merged: true }).github);
    expect(r.spawned).toEqual(rerun ? ["96"] : []);
   } finally { r.close(); }
  }
 });
});

describe("mergeability still computing after a merge moved the base", () => {
 const computing = (r: ReturnType<typeof rig>, pendingReads: number) => {
  r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
  const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
  const get = gh.github.getPr;
  let reads = 0;
  gh.github.getPr = async (...args) => ({ ...await get(...args), ...(reads++ < pendingReads ? { mergeState: "pending" as const, mergeabilityComputing: true as const } : {}) });
  const waits: number[] = [];
  const run = () => runMergeDesk({
   config: r.config, journal: r.journal, map: r.config.maps[0], token: "unused", botIdentity: BOT, github: gh.github,
   post: async () => "msg", spawn: async () => 4242, sleep: async (ms) => { waits.push(ms); },
  });
  return { gh, waits, run };
 };

 test("a PR the forge settles within the pass merges in that pass", async () => {
  const r = rig();
  try {
   const { gh, waits, run } = computing(r, 2);
   expect(await run()).toMatchObject({ merged: ["96"], pending: [] });
   expect(gh.merges).toEqual([{ n: 709, sha: CERTIFIED }]);
   expect(waits).toHaveLength(2);
  } finally { r.close(); }
 });

 test("a PR still computing after the re-reads waits for the next tick", async () => {
  const r = rig();
  try {
   const { gh, run } = computing(r, 100);
   expect(await run()).toMatchObject({ merged: [], pending: ["96"] });
   expect(gh.merges).toEqual([]);
  } finally { r.close(); }
 });
});

test("a PR pending on something other than mergeability is not re-read", async () => {
 const r = rig();
 try {
  r.journal.updateWorker("96", GAME, { status: "awaiting-merge", outcome: null });
  const gh = fakeGitHub({ comments: [review(CERTIFIED)], ci: GREEN });
  const get = gh.github.getPr;
  gh.github.getPr = async (...args) => ({ ...await get(...args), mergeState: "pending" as const, mergeDetail: "ci_still_running" });
  const waits: number[] = [];
  const result = await runMergeDesk({
   config: r.config, journal: r.journal, map: r.config.maps[0], token: "unused", botIdentity: BOT, github: gh.github,
   post: async () => "msg", spawn: async () => 4242, sleep: async (ms) => { waits.push(ms); },
  });
  expect(result).toMatchObject({ merged: [], pending: ["96"] });
  expect(waits).toEqual([]);
  expect(gh.calls.filter((c) => c === "getPr")).toHaveLength(1);
 } finally { r.close(); }
});

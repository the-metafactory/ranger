import { describe, expect, test } from "bun:test";
import type { IssueComment } from "../src/forge.ts";
import { gatingFindings, openPassLedger, PASS_LIMITS, passRecord, recordedPasses, unrecordedBaseMerges, writtenByTool } from "../src/pass-ledger.ts";
import {
 baseMergeMarker,
 ciFixMarker,
 ciFixStateAt,
 ciRerunMarker,
 finishFixMarker,
 passPortOver,
 probeFixMarker,
 probeFixStateAt,
 probeMarker,
 recordedBaseMerges,
 recordedCiFixes,
 recordedCiReruns,
 recordedFinishFixes,
 recordedProbeFixes,
 recordedProbes,
 recordedReviews,
 reviewMarker,
} from "./pass-markers.ts";

const BOT = "ivy-bot";
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const DIGEST = "d".repeat(64);

const by = (author: string, ...bodies: string[]): IssueComment[] => bodies.map((body, i) => ({ id: i + 1, author, body }));

const written: [string, string, string][] = [
 ["a review", reviewMarker(3, { commitId: A, blockers: 1, majors: 2, nits: 4 }), `<!-- ranger:review round=3 sha=${A} blockers=1 majors=2 nits=4 -->`],
 ["a review with every field", reviewMarker(3, { commitId: A, blockers: 0, majors: 2, nits: 4, settled: 2 }, "codex", B),
  `<!-- ranger:review round=3 sha=${A} blockers=0 majors=2 nits=4 settled=2 carried=${B} substrate=codex -->`],
 ["a passing probe run", probeMarker({ sha: A, passed: true, selected: "4", mode: "semantic" }), `<!-- ranger:probes sha=${A} result=pass selected=4 mode=semantic -->`],
 ["a probe run with every field", probeMarker({
  sha: A, passed: false, selected: "?", mode: "all", baseRed: ["a.mjs", "b.js"], baseRedCache: { sha: B, probes: ["a.mjs"] },
  baseRedUnconfirmed: { sha: C, probes: ["b.js"], exit: -1 }, carried: DIGEST,
 }), `<!-- ranger:probes sha=${A} result=fail selected=? mode=all base-red=a.mjs,b.js base-red-cache-sha=${B} base-red-cache=a.mjs base-red-unconfirmed-sha=${C} base-red-unconfirmed-exit=-1 base-red-unconfirmed=b.js carried=${DIGEST} -->`],
 ["a probe run with empty lists", probeMarker({ sha: A, passed: true, selected: "0", mode: "none", baseRed: [], baseRedCache: { sha: B, probes: [] }, baseRedUnconfirmed: { sha: C, probes: [], exit: 1 } }),
  `<!-- ranger:probes sha=${A} result=pass selected=0 mode=none -->`],
 ["a base merge for a conflict", baseMergeMarker(A, "main"),
  `<!-- ranger:base-merge sha=${A} base=main -->\n**Base merge** — origin/main conflicted with the branch, so a worker merged it in at \`aaaaaaaa\`. The next sage round reviews the merged branch.`],
 ["a base merge ranger made", baseMergeMarker(A, "main", { behind: 7, limit: 3 }, "ranger"),
  `<!-- ranger:base-merge sha=${A} base=main -->\n**Base merge** — the branch was 7 commit(s) behind origin/main (limit 3), so ranger merged it in at \`aaaaaaaa\`. The next sage round reviews the merged branch.`],
 ["a base merge for a red CI", baseMergeMarker(A, "main", { behind: 7, limit: 0, ciRed: "r".repeat(250) }),
  `<!-- ranger:base-merge sha=${A} base=main -->\n**Base merge** — CI was red (${"r".repeat(200)}) and the branch was 7 commit(s) behind origin/main, so a worker merged it in at \`aaaaaaaa\`. The next sage round reviews the merged branch.`],
 ["a CI fix", ciFixMarker({ sha: B, red: A, reason: "x".repeat(350) }),
  `<!-- ranger:ci-fix sha=${B} red=${A} -->\n**CI fix pass** — CI was red at \`aaaaaaaa\` (${"x".repeat(300)}), so a worker fixed it at \`bbbbbbbb\`. The next sage round reviews the fix.`],
 ["a CI fix that changed nothing", ciFixMarker({ sha: A, red: A, reason: "lint" }),
  `<!-- ranger:ci-fix sha=${A} red=${A} -->\n**CI fix pass** — CI was red at \`aaaaaaaa\` (lint), and a worker found nothing in the branch to change. Ranger reruns the failed jobs once before it parks the node for the principal.`],
 ["a probe fix", probeFixMarker({ sha: B, red: A, failed: ["probe-hud.mjs", "rm -rf", "x.js"] }),
  `<!-- ranger:probe-fix sha=${B} red=${A} -->\n**Probe fix pass** — probes failed at \`aaaaaaaa\` on this branch (probe-hud.mjs, x.js), so a worker fixed it at \`bbbbbbbb\`. The next sage round reviews the fix, and the probes run again.`],
 ["a probe fix that changed nothing", probeFixMarker({ sha: A, red: A, failed: ["x.js"] }),
  `<!-- ranger:probe-fix sha=${A} red=${A} -->\n**Probe fix pass** — probes failed at \`aaaaaaaa\` on this branch (x.js), and a worker found nothing in the branch to change. Ranger leaves it for the principal.`],
 ["a finish pass", finishFixMarker({ sha: B, red: A }),
  `<!-- ranger:finish-fix sha=${B} red=${A} -->\n**Finish pass** — the sage round at \`aaaaaaaa\` had no blocker or major but asked behavior, check or unclassified-impact changes, so a worker answered them at \`bbbbbbbb\`. The next sage round reviews the fix.`],
 ["a finish pass that changed nothing", finishFixMarker({ sha: A, red: A }),
  `<!-- ranger:finish-fix sha=${A} red=${A} -->\n**Finish pass** — the sage round at \`aaaaaaaa\` had no blocker or major but asked behavior, check or unclassified-impact changes, and the worker committed nothing. The findings left open are filed after the merge.`],
 ["a CI rerun", ciRerunMarker({ sha: A, jobs: ["build", "lint"] }),
  `<!-- ranger:ci-rerun sha=${A} -->\n**CI rerun** — a CI fix pass at \`aaaaaaaa\` found nothing in the branch to change, so ranger asked the CI to rerun the failed job(s) (build, lint) once. A red again at this head is the principal's.`],
 ["a CI rerun with no named job", ciRerunMarker({ sha: A, jobs: [] }),
  `<!-- ranger:ci-rerun sha=${A} -->\n**CI rerun** — a CI fix pass at \`aaaaaaaa\` found nothing in the branch to change, so ranger asked the CI to rerun the failed job(s) (the failed jobs) once. A red again at this head is the principal's.`],
];

const pairs = { "ci-fix": recordedCiFixes, "probe-fix": recordedProbeFixes, "finish-fix": recordedFinishFixes } as const;
const pairKinds = Object.keys(pairs) as (keyof typeof pairs)[];

describe("the comments open pull requests already carry", () => {
 test.each(written)("%s is written byte for byte", (_what, marker, expected) => {
  expect(marker).toBe(expected);
 });

 test("a probe run reads back every field, and drops names that are no probe file", () => {
  const record = {
   sha: A, passed: true, selected: "2", mode: "all", baseRed: ["a.mjs"], baseRedCache: { sha: B, probes: ["a.mjs"] },
   baseRedUnconfirmed: { sha: C, probes: ["b.js"], exit: -1 }, carried: DIGEST,
  };
  expect(recordedProbes(by(BOT, probeMarker(record)), BOT)).toEqual([record]);
  const odd = `<!-- ranger:probes sha=${A} result=pass selected=? mode=all base-red=a.mjs,notes.txt base-red-cache-sha=${B} base-red-cache=notes.txt -->`;
  expect(recordedProbes(by(BOT, odd), BOT)).toEqual([{ sha: A, passed: true, selected: "?", mode: "all", baseRed: ["a.mjs"] }]);
 });

 test("a base merge reads back its commit, with or without a base", () => {
  const comments = by(BOT, baseMergeMarker(A, "release/1.0+hotfix"), `<!-- ranger:base-merge sha=${B} -->`, `<!-- ranger:base-merge sha=${C} base= -->`);
  expect(recordedBaseMerges(comments, BOT)).toEqual([{ sha: A }, { sha: B }, { sha: C }]);
 });

 test.each(pairKinds)("%s reads back its commit and the red head it answered, in comment order", (kind) => {
  const comments = by(BOT, `<!-- ranger:${kind} sha=${B} red=${A} -->\ntext`, "prose", `<!-- ranger:${kind} sha=${C} red=${C} -->`, `<!-- ranger:${kind} sha=${B} red=${A} -->`);
  expect(pairs[kind](comments, BOT)).toEqual([{ sha: B, red: A }, { sha: C, red: C }, { sha: B, red: A }]);
 });

 test("the finish pass and the CI rerun read back what they wrote", () => {
  expect(recordedFinishFixes(by(BOT, finishFixMarker({ sha: B, red: A }), finishFixMarker({ sha: A, red: A })), BOT)).toEqual([{ sha: B, red: A }, { sha: A, red: A }]);
  expect(recordedCiReruns(by(BOT, ciRerunMarker({ sha: A, jobs: ["build"] }), ciRerunMarker({ sha: B, jobs: [] })), BOT)).toEqual([{ sha: A }, { sha: B }]);
 });

 test("each kind reads only its own comments", () => {
  const all = by(BOT, ...written.map(([, marker]) => marker));
  expect(recordedReviews(all, BOT)).toHaveLength(2);
  expect(recordedProbes(all, BOT)).toHaveLength(3);
  expect(recordedBaseMerges(all, BOT)).toHaveLength(3);
  for (const kind of pairKinds) expect(pairs[kind](all, BOT)).toEqual([{ sha: B, red: A }, { sha: A, red: A }]);
  expect(recordedCiReruns(all, BOT)).toHaveLength(2);
 });

 test("another account's comments count for no kind", () => {
  const all = by("mallory", ...written.map(([, marker]) => marker));
  for (const read of [recordedReviews, recordedProbes, recordedBaseMerges, recordedCiReruns, ...Object.values(pairs)]) expect(read(all, BOT)).toEqual([]);
 });

 test("only a review must open its comment; every other kind counts inside one too", () => {
  const quoted = by(BOT, ...written.map(([, marker]) => `> ${marker}`));
  expect(recordedReviews(quoted, BOT)).toEqual([]);
  expect(recordedProbes(quoted, BOT)).toHaveLength(3);
  expect(recordedBaseMerges(quoted, BOT)).toHaveLength(3);
  for (const kind of pairKinds) expect(pairs[kind](quoted, BOT)).toHaveLength(2);
  expect(recordedCiReruns(quoted, BOT)).toHaveLength(2);
 });

 test("a malformed marker is no record", () => {
  const bad = by(BOT,
   `<!-- ranger:review round=1 sha=${A} blockers=0 majors=0 -->`,
   "<!-- ranger:review round=1 sha=abc blockers=0 majors=0 nits=0 -->",
   `<!-- ranger:probes sha=${A} result=maybe selected=1 mode=all -->`,
   `<!-- ranger:probes sha=${A} result=pass selected=1 mode=all carried=${"e".repeat(39)} -->`,
   "<!-- ranger:base-merge sha=ABCDEF0 -->",
   ...pairKinds.flatMap((kind) => [`<!-- ranger:${kind} sha=${A} -->`, `<!-- ranger:${kind} sha=${A} red=zzz -->`, `<!-- ranger:${kind} red=${A} sha=${B} -->`]),
   "<!-- ranger:ci-rerun sha=abc -->",
   "<!-- ranger:ci-rerun -->");
  for (const read of [recordedReviews, recordedProbes, recordedBaseMerges, recordedCiReruns, ...Object.values(pairs)]) expect(read(bad, BOT)).toEqual([]);
 });

 test("an unknown attribute is ignored on a review and voids every other kind", () => {
  const extra = by(BOT, ...written.map(([, marker]) => marker.replace(" -->", " later=1 -->")));
  expect(recordedReviews(extra, BOT)).toHaveLength(2);
  for (const read of [recordedProbes, recordedBaseMerges, recordedCiReruns, ...Object.values(pairs)]) expect(read(extra, BOT)).toEqual([]);
 });
});

describe("what the fix passes leave at a head", () => {
 test.each([["ci-fix", ciFixStateAt], ["probe-fix", probeFixStateAt]] as const)("%s: a red head counts once, an unpushed fix not at all, an empty pass only as found-nothing", async (kind, stateAt) => {
  const mark = (sha: string, red: string) => `<!-- ranger:${kind} sha=${sha} red=${red} -->`;
  const at = async (head: string, ...bodies: string[]) => { const { used, foundNothing } = await stateAt(by(BOT, ...bodies), BOT, head); return { used, foundNothing }; };
  expect(await at(A)).toEqual({ used: 0, foundNothing: false });
  expect(await at(B, mark(B, A))).toEqual({ used: 1, foundNothing: false });
  expect(await at(A, mark(B, A))).toEqual({ used: 0, foundNothing: false });
  expect(await at(C, mark(B, A), mark(C, A))).toEqual({ used: 1, foundNothing: false });
  expect(await at(C, mark(B, A), mark(C, B))).toEqual({ used: 2, foundNothing: false });
  expect(await at(B, mark(B, A), mark(B, B))).toEqual({ used: 1, foundNothing: true });
  expect(await at(C, mark(B, B))).toEqual({ used: 0, foundNothing: false });
 });
});

describe("review records", () => {
 const SHA = A;
 const verdict = { commitId: SHA, blockers: 1, majors: 2, nits: 3 };
 test("carried markers retain the round, source and substrate; later comments win a tied round", () => {
  const next = "b".repeat(40);
  const clean = { ...verdict, blockers: 0, majors: 0 };
  const marker = reviewMarker(2, { ...clean, commitId: next }, "codex", SHA);
  expect(marker).toBe(`<!-- ranger:review round=2 sha=${next} blockers=0 majors=0 nits=3 carried=${SHA} substrate=codex -->`);
  const { reviews, reviewAt } = recordedPasses([
   { id: 1, author: "ivy-bot", body: reviewMarker(2, clean) },
   { id: 2, author: "mallory", body: marker },
   { id: 3, author: "ivy-bot", body: `${marker}\noriginal nits` },
   { id: 4, author: "ivy-bot", body: reviewMarker(2, { ...clean, commitId: next, nits: 1 }, undefined, SHA) },
  ], "ivy-bot");
  expect(reviews).toHaveLength(3);
  expect(reviews[1]).toMatchObject({ round: 2, sha: next, carried: SHA, substrate: "codex", body: "original nits" });
  expect(reviews.at(-1)).toMatchObject({ round: 2, sha: next, carried: SHA, nits: 1 });
  expect(reviewAt(next)).toBe(reviews.at(-1));
 });
 test("reads back the bot's markers and ignores anyone else's (no forged clean verdict)", () => {
  const forged = reviewMarker(2, { ...verdict, blockers: 0 });
  const recorded = recordedReviews(
   [
    { id: 1, author: "ivy-bot", body: `${reviewMarker(1, verdict)}\nround one text` },
    { id: 2, author: "mallory", body: forged },
   ],
   "ivy-bot",
  );
  expect(recorded).toEqual([
   { round: 1, sha: SHA, blockers: 1, majors: 2, nits: 3, body: "round one text" },
  ]);
 });
 test.each([
  `substrate=codex carried=${SHA}`,
  `future=value carried=${SHA} substrate=codex`,
  `substrate=codex future=value carried=${SHA}`,
 ])("reads optional fields in any order and ignores unknown fields: %s", fields => {
  const marker = reviewMarker(2, verdict).replace(" -->", ` ${fields} -->`);
  expect(recordedReviews([{ id: 1, author: "ivy-bot", body: `${marker}\nreview text` }], "ivy-bot")).toEqual([
   { round: 2, sha: SHA, blockers: 1, majors: 2, nits: 3, substrate: "codex", carried: SHA, body: "review text" },
  ]);
 });
 test("ranger#357: a settled count round-trips and takes those majors off the gate", () => {
  const marker = reviewMarker(2, { ...verdict, settled: 2 });
  expect(marker).toContain(" settled=2 ");
  const [review] = recordedReviews([{ id: 1, author: "ivy-bot", body: `${marker}\nreview text` }], "ivy-bot");
  expect(review).toMatchObject({ majors: 2, settled: 2 });
  expect(gatingFindings(review)).toBe(1);
  expect(reviewMarker(2, { ...verdict, settled: 0 })).not.toContain("settled");
 });
 test.each(["settled=x", "settled=3"])("ignores a malformed or over-count settled field: %s", fields => {
  const marker = reviewMarker(2, verdict).replace(" -->", ` ${fields} -->`);
  expect(recordedReviews([{ id: 1, author: "ivy-bot", body: marker }], "ivy-bot")).toEqual([]);
 });
 test.each(["carried=not-a-sha", "carried=abc", "substrate=bad/value"])("ignores malformed known fields: %s", fields => {
  const marker = reviewMarker(2, verdict).replace(" -->", ` ${fields} -->`);
  expect(recordedReviews([{ id: 1, author: "ivy-bot", body: marker }], "ivy-bot")).toEqual([]);
 });
});

describe("node #106: the newest review at a head is the one that stands", () => {
 const at = (round: number, sha: string, majors: number, author = BOT): IssueComment => ({
  id: round,
  author,
  body: `${reviewMarker(round, { commitId: sha, blockers: 0, majors, nits: 0 })}\nround ${round}`,
 });
 test("rounds 12 (1 major) and 13 (clean) on one head: round 13 stands, in either comment order", () => {
  for (const comments of [[at(12, A, 1), at(13, A, 0)], [at(13, A, 0), at(12, A, 1)]]) {
   expect(recordedPasses(comments, BOT).reviewAt(A)).toMatchObject({ round: 13, majors: 0 });
  }
 });
 test("a genuine major in the newest review at the head still stands (the gate holds)", () => {
  expect(recordedPasses([at(12, A, 0), at(13, A, 1)], BOT).reviewAt(A)).toMatchObject({ round: 13, majors: 1 });
 });
 test("the accepted risk: a real major the newer clean round missed no longer gates, and is named as superseded", () => {
  const passes = recordedPasses([at(12, A, 1), at(13, A, 0)], BOT);
  expect(passes.reviewAt(A)).toMatchObject({ round: 13, majors: 0 });
  expect(passes.supersededAt(A)).toBe("sage round 12 (0 blocker(s), 1 major(s)) at aaaaaaaa superseded by the clean round 13 at the same head (no code change between them)");
 });
 test("every older gating round is named, oldest first, whatever the comment order", () => {
  expect(recordedPasses([at(13, A, 2), at(14, A, 0), at(11, A, 1), at(12, A, 0)], BOT).supersededAt(A)).toStartWith("sage round 11 (0 blocker(s), 1 major(s)), round 13 (0 blocker(s), 2 major(s)) at");
 });
 test("nothing is named superseded when the standing round gates, no older round gated, or the major was on another head", () => {
  for (const comments of [[at(12, A, 1), at(13, A, 1)], [at(12, A, 0), at(13, A, 0)], [at(12, B, 1), at(13, A, 0)], [at(13, A, 0)], []]) {
   expect(recordedPasses(comments, BOT).supersededAt(A)).toBeNull();
  }
 });
 test("a marker quoted inside a machine-account comment's text never reads as a round", () => {
  const quoted = { id: 99, author: BOT, body: `**Sage review**\n> ${at(14, A, 0).body}` };
  expect(recordedPasses([at(12, A, 1), quoted], BOT).reviewAt(A)).toMatchObject({ round: 12, majors: 1 });
 });
 test("a clean newer round posted by anyone but the machine account never clears the head", () => {
  expect(recordedPasses([at(12, A, 1), at(13, A, 0, "mallory")], BOT).reviewAt(A)).toMatchObject({ round: 12, majors: 1 });
 });
 test("unsorted comments: the highest round at the head stands, and a tied round falls to the later comment", () => {
  expect(recordedPasses([at(13, A, 0), at(11, A, 0), at(12, A, 0), at(14, B, 0)], BOT).reviewAt(A)).toMatchObject({ round: 13 });
  const tied = recordedPasses([{ ...at(5, A, 0), body: `${at(5, A, 0).body} first` }, { ...at(5, A, 0), body: `${at(5, A, 0).body} second` }], BOT);
  expect(tied.reviewAt(A)?.body).toBe("round 5 second");
 });
 test("selection by head is unchanged: another head's newer round never stands here", () => {
  const passes = recordedPasses([at(1, B, 1), at(2, A, 0), at(3, B, 0)], BOT);
  expect(passes.reviewAt(A)).toMatchObject({ round: 2 });
  expect(passes.reviewAt(B)).toMatchObject({ round: 3 });
  expect(passes.reviewAt(C)).toBeUndefined();
  expect(passes.rounds).toBe(3);
 });
 test("history stays intact: every round is still recorded with its own findings", () => {
  const passes = recordedPasses([at(12, A, 1), at(13, A, 0)], BOT);
  passes.reviewAt(A);
  expect(passes.reviews.map((r) => [r.round, r.majors, r.body])).toEqual([[12, 1, "round 12"], [13, 0, "round 13"]]);
 });
});

describe("the fix passes' budgets", () => {
 test("an unpushed CI fix leaves the budget whole; an empty pass spends none of it", () => {
  const passes = recordedPasses(by(BOT, ciFixMarker({ sha: B, red: A, reason: "lint" }), ciFixMarker({ sha: B, red: B, reason: "lint" })), BOT);
  expect(passes.ciFixAt(A)).toEqual({ used: 0, left: PASS_LIMITS.ciFix, foundNothing: false });
  expect(passes.ciFixAt(B)).toEqual({ used: 1, left: PASS_LIMITS.ciFix - 1, foundNothing: true });
 });
 test("probe fixes are their own budget: CI fixes do not count against it, nor it against them", async () => {
  const comments = [...by(BOT, ciFixMarker({ sha: B, red: A, reason: "lint" }), probeFixMarker({ sha: B, red: A, failed: ["probe-hud.mjs"] })), ...by("drive-by", probeFixMarker({ sha: A, red: A, failed: [] }))];
  const ledger = await open(comments, B);
  expect(await ledger.fixBudget("probe-fix", B)).toEqual({ used: 1, left: 0, foundNothing: false });
  expect(await ledger.fixBudget("ci-fix", B)).toEqual({ used: 1, left: 1, foundNothing: false });
  expect(await (await open(comments.slice(0, 1), B)).fixBudget("probe-fix", B)).toEqual({ used: 0, left: 1, foundNothing: false });
 });
 test("base merges count once each, and only the ones the head contains", async () => {
  const passes = recordedPasses(by(BOT, baseMergeMarker(A, "main"), baseMergeMarker(A, "main"), baseMergeMarker(B, "main")), BOT);
  expect(await passes.baseMergesLeft(C, (sha, head) => Promise.resolve(sha === A && head === C))).toBe(1);
  expect(await passes.baseMergesLeft(C, () => Promise.resolve(true))).toBe(0);
 });
 test("before a change request exists the merges are counted in the run", () => {
  const merges = unrecordedBaseMerges();
  expect(merges.left()).toBe(PASS_LIMITS.baseMerge);
  merges.spend();
  expect(merges.left()).toBe(PASS_LIMITS.baseMerge - 1);
 });
});

const open = (comments: IssueComment[], head: string, port = passPortOver(comments)) =>
 openPassLedger(port, { comments: [...comments], machine: BOT, head, reviewRounds: 2 });

describe("one run's ledger", () => {
 const fix = { kind: "ci-fix", sha: B, red: A, reason: "lint" } as const;

 test("each landed pass grants a round; an unpushed one and an empty one grant none", async () => {
  expect((await open([], A)).cap).toBe(2);
  const landed = by(BOT, baseMergeMarker(A, "main"), ciFixMarker({ sha: B, red: A, reason: "x" }), probeFixMarker({ sha: C, red: B, failed: [] }), finishFixMarker({ sha: C, red: B }));
  expect((await open(landed, C)).cap).toBe(6);
  expect((await open(by(BOT, ciFixMarker({ sha: B, red: A, reason: "x" })), A)).cap).toBe(2);
  const empty = by(BOT, ciFixMarker({ sha: A, red: A, reason: "x" }), probeFixMarker({ sha: A, red: A, failed: [] }), finishFixMarker({ sha: A, red: A }));
  expect((await open(empty, A)).cap).toBe(2);
 });

 test("one finish pass is all a node gets, whether it changed anything or not", async () => {
  expect((await open([], A)).finishLeft).toBe(1);
  expect((await open(by(BOT, finishFixMarker({ sha: B, red: A })), B)).finishLeft).toBe(0);
  expect((await open(by(BOT, finishFixMarker({ sha: A, red: A })), A)).finishLeft).toBe(0);
 });

 test.each([
  [{ kind: "base-merge", sha: B, base: "main" }, ["record the base merge", "push"]],
  [fix, ["record the CI fix", "push"]],
  [{ kind: "probe-fix", sha: B, red: A, failed: ["x.js"] }, ["record the probe fix", "push"]],
  [{ kind: "finish-fix", sha: B, red: A }, ["push", "record the finish pass"]],
 ] as const)("$kind keeps its order of comment and push, and counts once both are done", async (pass, order) => {
  const steps: string[] = [];
  const comments: IssueComment[] = [];
  const base = passPortOver(comments);
  const ledger = await open(comments, A, { ...base, post: (body, action) => { steps.push(action); return base.post(body, action); } });
  await ledger.recordPass(pass, () => { steps.push("push"); expect(ledger.cap).toBe(2); return Promise.resolve(); });
  expect(steps).toEqual([...order]);
  expect(comments.map((c) => c.body)).toEqual([passRecord(pass)]);
  expect(ledger.cap).toBe(3);
 });

 test("a push that fails grants nothing, and leaves the comment only for a kind that posts first", async () => {
  const failing = () => Promise.reject(new Error("push refused"));
  const comments: IssueComment[] = [];
  const ledger = await open(comments, A);
  await expect(ledger.recordPass(fix, failing)).rejects.toThrow("push refused");
  await expect(ledger.recordPass({ kind: "finish-fix", sha: B, red: A }, failing)).rejects.toThrow("push refused");
  expect(comments).toHaveLength(1);
  expect(ledger.cap).toBe(2);
  expect(ledger.finishLeft).toBe(1);
 });

 test("a pass with nothing to push is recorded and grants no round; a finish pass is spent all the same", async () => {
  const comments: IssueComment[] = [];
  const ledger = await open(comments, A);
  await ledger.recordPass({ ...fix, sha: A });
  await ledger.recordPass({ kind: "finish-fix", sha: A, red: A });
  expect(comments).toHaveLength(2);
  expect(ledger.cap).toBe(2);
  expect(ledger.finishLeft).toBe(0);
  expect((await ledger.fixBudget("ci-fix", A)).foundNothing).toBe(true);
 });

 test("the run's own count holds when the comments show fewer passes", async () => {
  const comments: IssueComment[] = [];
  const ledger = await open(comments, A, { ...passPortOver(comments), landed: () => Promise.resolve(false) });
  await ledger.recordPass(fix, () => Promise.resolve());
  await ledger.recordPass({ kind: "base-merge", sha: C, base: "main" }, () => Promise.resolve());
  comments.length = 0;
  expect((await ledger.fixBudget("ci-fix", C)).used).toBe(1);
  await ledger.headRead(C);
  await ledger.worktreePushed(C);
  expect(ledger.baseMerges).toEqual({ used: 1, left: 1 });
  expect(ledger.cap).toBe(4);
 });

 test("a fix found in the comments bounds the budget, but grants its round only once the worktree is pushed", async () => {
  const comments = by(BOT, ciFixMarker({ sha: B, red: A, reason: "lint" }), probeFixMarker({ sha: B, red: A, failed: [] }));
  const ledger = await open(comments, A);
  expect((await ledger.fixBudget("ci-fix", B)).used).toBe(1);
  await ledger.headRead(B);
  expect(ledger.cap).toBe(2);
  await ledger.worktreePushed(B);
  expect(ledger.cap).toBe(4);
 });

 test("a base merge another writer recorded counts once a head that holds it is read", async () => {
  const comments: IssueComment[] = [];
  const ledger = await open(comments, A, passPortOver(comments, (sha, head) => sha === B && head === B));
  comments.push(...by(BOT, baseMergeMarker(B, "main", { behind: 1, limit: 0 }, "ranger")));
  await ledger.headRead(A);
  expect(ledger.baseMerges.used).toBe(0);
  await ledger.headRead(B);
  expect(ledger.baseMerges).toEqual({ used: 1, left: 1 });
 });

 test("a review recorded in the run stands with its own body, after the ones the comments held", async () => {
  const comments = by(BOT, `${reviewMarker(1, { commitId: A, blockers: 1, majors: 0, nits: 0 })}\nfirst`);
  const ledger = await open(comments, B);
  expect(ledger.reviewAt(B)).toBeUndefined();
  const review = { round: 2, sha: B, blockers: 0, majors: 0, nits: 0, body: "the full text" };
  await ledger.recordReview(review, "what the change request shows");
  expect(comments.at(-1)?.body).toBe("what the change request shows");
  expect(ledger.reviewAt(B)).toBe(review);
  expect(ledger.rounds).toBe(2);
  expect(ledger.reviews.map((r) => r.body)).toEqual(["first", "the full text"]);
 });
});

test("a comment ranger or sage wrote is known by its marker, whoever posted it", () => {
 expect(writtenByTool("text\n<!-- sage:reviewed-commit:abc -->")).toBe(true);
 for (const [, marker] of written) expect(writtenByTool(marker)).toBe(true);
 expect(writtenByTool("Ruling: keep the cache.")).toBe(false);
});

import { describe, expect, test } from "bun:test";
import type { IssueComment } from "../src/forge.ts";
import {
 baseMergeMarker,
 ciFixMarker,
 ciFixStateAt,
 ciRerunMarker,
 finishFixMarker,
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

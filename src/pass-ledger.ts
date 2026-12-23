import type { IssueComment } from "./forge.ts";
import { PROBE_FILE } from "./outcomes.ts";

/** How many passes of each kind one node gets; each has its own budget, apart from the review rounds. */
export const PASS_LIMITS = { baseMerge: 2, ciFix: 2, probeFix: 1, finishFix: 1 } as const;

export interface RecordedReview {
 round: number;
 sha: string;
 blockers: number;
 majors: number;
 nits: number;
 settled?: number;
 substrate?: string;
 carried?: string;
 body: string;
}

export interface RecordedProbe {
 sha: string;
 passed: boolean;
 selected: string;
 mode: string;
 baseRed?: string[];
 baseRedCache?: { sha: string; probes: string[] };
 baseRedUnconfirmed?: { sha: string; probes: string[]; exit: number };
 carried?: string;
}

/** The red head a fix pass answered and the commit it left there; the two are equal when it changed nothing. */
export interface RecordedFix {
 sha: string;
 red: string;
}

/** Why a branch that does not conflict is merged up: how far it trails its base, the limit, and the red CI that waives the limit. */
export interface StaleBase {
 behind: number;
 limit: number;
 ciRed?: string;
}

interface BaseMergePass {
 kind: "base-merge";
 sha: string;
 base: string;
 stale?: StaleBase;
 mergedBy?: "ranger";
}

type FixPass =
 | ({ kind: "ci-fix"; reason: string } & RecordedFix)
 | ({ kind: "probe-fix"; failed: readonly string[] } & RecordedFix)
 | ({ kind: "finish-fix" } & RecordedFix);

/** A pass ranger records in a comment of its change request. */
export type Pass =
 | ({ kind: "review" } & Omit<RecordedReview, "body">)
 | ({ kind: "probes" } & RecordedProbe)
 | BaseMergePass
 | FixPass
 | { kind: "ci-rerun"; sha: string; jobs: string[] };

/** What a kind of fix pass has used and has left at a head; `foundNothing` when one already changed nothing there. */
export interface FixBudget {
 used: number;
 left: number;
 foundNothing: boolean;
}

type Landed = (sha: string, head: string) => Promise<boolean>;

/**
 * The reviews a change request carries. The highest round at a head stands,
 * and a later one on a tie, even when it is clean and an older round there
 * found a major: a reviewer can miss what it once found, so `supersededAt`
 * names every gating round a clean one set aside.
 */
export interface ReviewRecord {
 readonly reviews: readonly RecordedReview[];
 readonly rounds: number;
 reviewAt(head: string): RecordedReview | undefined;
 supersededAt(head: string): string | null;
}

/** Everything the machine account's comments record. */
export interface RecordedPasses extends ReviewRecord {
 readonly probes: readonly RecordedProbe[];
 readonly baseMerges: readonly { sha: string }[];
 readonly ciFixes: readonly RecordedFix[];
 readonly probeFixes: readonly RecordedFix[];
 readonly finishFixes: readonly RecordedFix[];
 readonly ciReruns: readonly { sha: string }[];
 passingProbeAt(head: string): RecordedProbe | undefined;
 ciFixAt(head: string): FixBudget;
 baseMergesLeft(head: string, landed: Landed): Promise<number>;
}

/** The change request and the branch, as the ledger reaches them; `post` names the action its fence guards. */
export interface PassPort {
 comments(): Promise<IssueComment[]>;
 post(body: string, action: string): Promise<void>;
 landed: Landed;
}

/** One run's budgets over a change request: the comments' counts, and what this run spent on top. */
export interface PassLedger extends ReviewRecord {
 readonly cap: number;
 readonly baseMerges: { used: number; left: number };
 readonly finishLeft: number;
 headRead(head: string): Promise<void>;
 worktreePushed(head: string): Promise<void>;
 fixBudget(kind: "ci-fix" | "probe-fix", head: string): Promise<FixBudget>;
 recordReview(review: RecordedReview, comment: string): Promise<void>;
 recordPass(pass: BaseMergePass | FixPass, push?: () => Promise<void>): Promise<void>;
}

const REVIEW = /^<!-- ranger:review round=(\d+) sha=([0-9a-f]{7,64}) blockers=(\d+) majors=(\d+) nits=(\d+)((?:\s+[\w-]+=[^\s<>]+)*) -->/;
const PROBES =
 /<!-- ranger:probes sha=([0-9a-f]{7,64}) result=(pass|fail) selected=(\d+|\?) mode=([\w-]+)(?: base-red=([\w.,-]+))?(?: base-red-cache-sha=([0-9a-f]{40}) base-red-cache=([\w.,-]+))?(?: base-red-unconfirmed-sha=([0-9a-f]{40}) base-red-unconfirmed-exit=(-?\d+) base-red-unconfirmed=([\w.,-]+))?(?: carried=([0-9a-f]{64}|[0-9a-f]{40}))? -->/;
const BASE_MERGE = /<!-- ranger:base-merge sha=([0-9a-f]{7,64})(?: base=[^\s>]*)? -->/;
const CI_FIX = /<!-- ranger:ci-fix sha=([0-9a-f]{7,64}) red=([0-9a-f]{7,64}) -->/;
const PROBE_FIX = /<!-- ranger:probe-fix sha=([0-9a-f]{7,64}) red=([0-9a-f]{7,64}) -->/;
const FINISH_FIX = /<!-- ranger:finish-fix sha=([0-9a-f]{7,64}) red=([0-9a-f]{7,64}) -->/;
const CI_RERUN = /<!-- ranger:ci-rerun sha=([0-9a-f]{7,64}) -->/;
const TOOL = /<!--\s*(?:ranger|sage):/;

/** Whether ranger or sage wrote this comment, whichever account posted it. */
export function writtenByTool(body: string): boolean {
 return TOOL.test(body);
}

/** Why a base merge pass ran, in the words the record, the journal and the push detail share. */
export function baseMergeWhy(base: string, stale?: StaleBase): string {
 if (stale === undefined) return `origin/${base} conflicted with the branch`;
 if (stale.ciRed !== undefined) return `CI was red (${stale.ciRed.slice(0, 200)}) and the branch was ${stale.behind} commit(s) behind origin/${base}`;
 return `the branch was ${stale.behind} commit(s) behind origin/${base} (limit ${stale.limit})`;
}

/** The text that records a pass; a comment that carries it must start with it. */
export function passRecord(pass: Pass): string {
 const at = pass.sha.slice(0, 8);
 switch (pass.kind) {
  case "review": {
   const settled = pass.settled === undefined || pass.settled === 0 ? "" : ` settled=${pass.settled}`;
   const carried = pass.carried === undefined ? "" : ` carried=${pass.carried}`;
   const substrate = pass.substrate === undefined ? "" : ` substrate=${pass.substrate}`;
   return `<!-- ranger:review round=${pass.round} sha=${pass.sha} blockers=${pass.blockers} majors=${pass.majors} nits=${pass.nits}${settled}${carried}${substrate} -->`;
  }
  case "probes": return probesRecord(pass);
  case "base-merge":
   return `<!-- ranger:base-merge sha=${pass.sha} base=${pass.base} -->\n**Base merge** — ${baseMergeWhy(pass.base, pass.stale)}, so ${pass.mergedBy ?? "a worker"} merged it in at \`${at}\`. The next sage round reviews the merged branch.`;
  case "ci-rerun": {
   const what = (pass.jobs.length === 0 ? "the failed jobs" : pass.jobs.join(", ")).slice(0, 300);
   return `<!-- ranger:ci-rerun sha=${pass.sha} -->\n**CI rerun** — a CI fix pass at \`${at}\` found nothing in the branch to change, so ranger asked the CI to rerun the failed job(s) (${what}) once. A red again at this head is the principal's.`;
  }
  case "ci-fix":
  case "probe-fix":
  case "finish-fix": return `<!-- ranger:${pass.kind} sha=${pass.sha} red=${pass.red} -->\n${fixProse(pass)}`;
 }
}

function probesRecord(p: RecordedProbe): string {
 const names = (probes: string[]) => probes.join(",");
 const { baseRed = [], baseRedCache: cache, baseRedUnconfirmed: unconfirmed } = p;
 const red = baseRed.length === 0 ? "" : ` base-red=${names(baseRed)}`;
 const cached = cache === undefined || cache.probes.length === 0 ? "" : ` base-red-cache-sha=${cache.sha} base-red-cache=${names(cache.probes)}`;
 const doubted = unconfirmed === undefined || unconfirmed.probes.length === 0
  ? ""
  : ` base-red-unconfirmed-sha=${unconfirmed.sha} base-red-unconfirmed-exit=${unconfirmed.exit} base-red-unconfirmed=${names(unconfirmed.probes)}`;
 const carried = p.carried === undefined ? "" : ` carried=${p.carried}`;
 return `<!-- ranger:probes sha=${p.sha} result=${p.passed ? "pass" : "fail"} selected=${p.selected} mode=${p.mode}${red}${cached}${doubted}${carried} -->`;
}

function fixProse(pass: FixPass): string {
 const changed = pass.sha !== pass.red;
 const at = `\`${pass.sha.slice(0, 8)}\``;
 const red = `\`${pass.red.slice(0, 8)}\``;
 switch (pass.kind) {
  case "ci-fix":
   return `**CI fix pass** — CI was red at ${red} (${pass.reason.slice(0, 300)}), ${changed
    ? `so a worker fixed it at ${at}. The next sage round reviews the fix.`
    : "and a worker found nothing in the branch to change. Ranger reruns the failed jobs once before it parks the node for the principal."}`;
  case "probe-fix":
   return `**Probe fix pass** — probes failed at ${red} on this branch (${pass.failed.filter(isProbeFile).join(", ")}), ${changed
    ? `so a worker fixed it at ${at}. The next sage round reviews the fix, and the probes run again.`
    : "and a worker found nothing in the branch to change. Ranger leaves it for the principal."}`;
  case "finish-fix":
   return `**Finish pass** — the sage round at ${red} had no blocker or major but asked behavior, check or unclassified-impact changes, ${changed
    ? `so a worker answered them at ${at}. The next sage round reviews the fix.`
    : "and the worker committed nothing. The findings left open are filed after the merge."}`;
 }
}

const isProbeFile = (name: string) => PROBE_FILE.test(name);

/** The findings that gate a change request: blockers, and the majors not settled. */
export function gatingFindings(r: { blockers: number; majors: number; settled?: number }): number {
 return r.blockers + r.majors - (r.settled ?? 0);
}

function readReview(body: string): RecordedReview | null {
 const m = REVIEW.exec(body);
 if (m === null) return null;
 const fields = new Map(m[6].trim().split(/\s+/).filter(Boolean).map((field) => {
  const equals = field.indexOf("=");
  return [field.slice(0, equals), field.slice(equals + 1)];
 }));
 const carried = fields.get("carried");
 const substrate = fields.get("substrate");
 const settled = fields.get("settled");
 if (carried !== undefined && !/^[0-9a-f]{7,64}$/.test(carried)) return null;
 if (substrate !== undefined && !/^\w+$/.test(substrate)) return null;
 if (settled !== undefined && (!/^\d+$/.test(settled) || Number(settled) > Number(m[4]))) return null;
 return {
  round: Number(m[1]),
  sha: m[2],
  blockers: Number(m[3]),
  majors: Number(m[4]),
  nits: Number(m[5]),
  ...(settled === undefined ? {} : { settled: Number(settled) }),
  carried,
  substrate,
  body: body.replace(REVIEW, "").trim(),
 };
}

function readProbes(body: string): RecordedProbe | null {
 const m = PROBES.exec(body);
 if (m === null) return null;
 const names = (list: string | undefined) => (list ?? "").split(",").filter(isProbeFile);
 const baseRed = names(m[5]);
 const cached = names(m[7]);
 const unconfirmed = names(m[10]);
 return {
  sha: m[1],
  passed: m[2] === "pass",
  selected: m[3],
  mode: m[4],
  ...(baseRed.length > 0 ? { baseRed } : {}),
  ...(cached.length > 0 ? { baseRedCache: { sha: m[6], probes: cached } } : {}),
  ...(unconfirmed.length > 0 ? { baseRedUnconfirmed: { sha: m[8], probes: unconfirmed, exit: Number(m[9]) } } : {}),
  ...(m[11] ? { carried: m[11] } : {}),
 };
}

const readSha = (marker: RegExp) => (body: string): { sha: string } | null => {
 const m = marker.exec(body);
 return m === null ? null : { sha: m[1] };
};

const readFix = (marker: RegExp) => (body: string): RecordedFix | null => {
 const m = marker.exec(body);
 return m === null ? null : { sha: m[1], red: m[2] };
};

function reviewRecord(reviews: readonly RecordedReview[]): ReviewRecord {
 const reviewAt = (head: string) => reviews.reduce<RecordedReview | undefined>(
  (standing, r) => (r.sha === head && (standing === undefined || r.round >= standing.round) ? r : standing), undefined);
 return {
  reviews,
  rounds: reviews.reduce((most, r) => Math.max(most, r.round), 0),
  reviewAt,
  supersededAt: (head) => {
   const standing = reviewAt(head);
   if (standing === undefined || gatingFindings(standing) > 0) return null;
   const older = reviews.filter((r) => r !== standing && r.sha === head && gatingFindings(r) > 0).sort((a, b) => a.round - b.round);
   if (older.length === 0) return null;
   const rounds = older.map((r) => `round ${r.round} (${r.blockers} blocker(s), ${r.majors} major(s))`).join(", ");
   return `sage ${rounds} at ${head.slice(0, 8)} superseded by the clean round ${standing.round} at the same head (no code change between them)`;
  },
 };
}

function landedFixes(fixes: readonly RecordedFix[], head: string): number {
 return new Set(fixes.filter((f) => f.sha !== f.red && f.red !== head).map((f) => f.red)).size;
}

function fixBudgetAt(fixes: readonly RecordedFix[], head: string, limit: number, spent = 0): FixBudget {
 const used = Math.max(landedFixes(fixes, head), spent);
 return { used, left: Math.max(0, limit - used), foundNothing: fixes.some((f) => f.sha === f.red && f.red === head) };
}

async function landedMerges(merges: readonly { sha: string }[], head: string, landed: Landed): Promise<number> {
 let count = 0;
 for (const sha of new Set(merges.map((m) => m.sha))) if (await landed(sha, head)) count += 1;
 return count;
}

/** What `machine`'s comments on a change request record. Anyone else's comments record nothing. */
export function recordedPasses(comments: readonly IssueComment[], machine: string): RecordedPasses {
 const bodies = comments.filter((c) => c.author === machine).map((c) => c.body);
 const all = <T>(read: (body: string) => T | null): T[] => bodies.map(read).filter((record) => record !== null);
 const probes = all(readProbes);
 const baseMerges = all(readSha(BASE_MERGE));
 const ciFixes = all(readFix(CI_FIX));
 return {
  ...reviewRecord(all(readReview).sort((a, b) => a.round - b.round)),
  probes,
  baseMerges,
  ciFixes,
  probeFixes: all(readFix(PROBE_FIX)),
  finishFixes: all(readFix(FINISH_FIX)),
  ciReruns: all(readSha(CI_RERUN)),
  passingProbeAt: (head) => probes.find((p) => p.sha === head && p.passed),
  ciFixAt: (head) => fixBudgetAt(ciFixes, head, PASS_LIMITS.ciFix),
  baseMergesLeft: async (head, landed) => PASS_LIMITS.baseMerge - await landedMerges(baseMerges, head, landed),
 };
}

/**
 * Open the ledger for one run of the review loop, at the head the change
 * request shows. Each pass that lands grants the round that reviews it, so
 * `cap` grows with them. A count never falls during a run: the comments can
 * miss a pass this run made, and can hold one it did not.
 */
export async function openPassLedger(
 port: PassPort,
 at: { comments: readonly IssueComment[]; machine: string; head: string; reviewRounds: number },
): Promise<PassLedger> {
 const { machine } = at;
 const opening = recordedPasses(at.comments, machine);
 const reread = async () => recordedPasses(await port.comments(), machine);
 const landed = {
  "base-merge": await landedMerges(opening.baseMerges, at.head, port.landed),
  "ci-fix": landedFixes(opening.ciFixes, at.head),
  "probe-fix": landedFixes(opening.probeFixes, at.head),
  "finish-fix": opening.finishFixes.filter((f) => f.sha !== f.red).length,
 };
 let finishPasses = opening.finishFixes.length;
 let record = reviewRecord(opening.reviews);

 return {
  get reviews() { return record.reviews; },
  get rounds() { return record.rounds; },
  reviewAt: (head) => record.reviewAt(head),
  supersededAt: (head) => record.supersededAt(head),
  get cap() { return at.reviewRounds + landed["base-merge"] + landed["ci-fix"] + landed["probe-fix"] + landed["finish-fix"]; },
  get baseMerges() { return { used: landed["base-merge"], left: PASS_LIMITS.baseMerge - landed["base-merge"] }; },
  get finishLeft() { return PASS_LIMITS.finishFix - finishPasses; },
  headRead: async (head) => {
   landed["base-merge"] = Math.max(landed["base-merge"], await landedMerges((await reread()).baseMerges, head, port.landed));
  },
  worktreePushed: async (head) => {
   const passes = await reread();
   landed["ci-fix"] = Math.max(landed["ci-fix"], landedFixes(passes.ciFixes, head));
   landed["probe-fix"] = Math.max(landed["probe-fix"], landedFixes(passes.probeFixes, head));
  },
  fixBudget: async (kind, head) => {
   const passes = await reread();
   return kind === "ci-fix"
    ? fixBudgetAt(passes.ciFixes, head, PASS_LIMITS.ciFix, landed[kind])
    : fixBudgetAt(passes.probeFixes, head, PASS_LIMITS.probeFix, landed[kind]);
  },
  recordReview: async (review, comment) => {
   await port.post(comment, review.carried === undefined ? "post review" : "carry review");
   record = reviewRecord([...record.reviews, review]);
  },
  recordPass: async (pass, push) => {
   const post = () => port.post(passRecord(pass), RECORDING[pass.kind]);
   if (pass.kind === "finish-fix") {
    await push?.();
    await post();
    finishPasses += 1;
   } else {
    await post();
    await push?.();
   }
   if (push !== undefined) landed[pass.kind] += 1;
  },
 };
}

const RECORDING = {
 "base-merge": "record the base merge",
 "ci-fix": "record the CI fix",
 "probe-fix": "record the probe fix",
 "finish-fix": "record the finish pass",
} as const;

/** The base merges a node may make before it has a change request to record them on. */
export function unrecordedBaseMerges(): { left(): number; spend(): void } {
 let spent = 0;
 return { left: () => PASS_LIMITS.baseMerge - spent, spend: () => { spent += 1; } };
}

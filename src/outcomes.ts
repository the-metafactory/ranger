/**
 * The words ranger parks a node with, in one place (node #54): the implement
 * lane writes its review-cap and probe outcomes with these builders, and
 * `ranger serve` reads a parked row's reason class back with the matching
 * patterns, so the dashboard classifies by ranger's own rules rather than by
 * guessing at prose. Text-only imports: `serve.ts` reaches this module, and
 * its import graph must stay free of graph writes (`test/serve.test.ts`).
 * `forge-text.ts` names the change request the way its forge does (node #129).
 */

import { changeRequestLabel } from "./forge-text.ts";
import { describeLoad, type BusyReading, type HostLoadReading } from "./host-load.ts";
import { NEEDS_EYE_LABEL } from "./labels.ts";

/** Defined once in labels.ts; re-exported for the outcome texts that name it. */
export { NEEDS_EYE_LABEL } from "./labels.ts";

/** A probe file name as the runner prints it: no path, no shell metacharacters. */
export const PROBE_FILE = /^[\w.-]+\.m?js$/;

export function foreignPushParkOutcome(r: { here: string; label: string; prHead: string; branch: string; dirtyNote: string }): string {
 return `the worktree (${r.here.slice(0, 8)}) has commits ${r.label}'s head (${r.prHead.slice(0, 8)}) does not contain: someone pushed to ${r.branch} while this tree held unpushed work${r.dirtyNote}. ` +
  `Nothing was changed; merge or drop one side, then resume`;
}

export function rebaseConflictParkOutcome(r: { here: string; label: string; prHead: string; files: string[] }): string {
 return `rebase merge conflicts: the worktree (${r.here.slice(0, 8)}) and ${r.label}'s head (${r.prHead.slice(0, 8)}): ${r.files.join(", ")}. The merge was aborted; resolve the conflict, then resume`;
}

/** The park when a supervisor's own merge of the base conflicts (ranger issues #463, #322). */
export function behindBaseConflictParkOutcome(r: { why: string; branch: string; base: string; baseSha: string; behind: number; here: string; files: string[] }): string {
 return `${r.why} with ${r.branch} ${r.behind} commit(s) behind origin/${r.base}, and merging origin/${r.base} at ${r.baseSha} conflicts in: ${r.files.join(", ")}. ` +
  `The merge was aborted; the worktree is back at ${r.here.slice(0, 8)} and the merge was not pushed. Merge the base and resolve the conflict, then resume`;
}

export function parseHeadPark(outcome: string): { kind: "foreign" | "conflict"; here: string; prHead: string } | null {
 const foreign = /^the worktree \(([0-9a-f]{8})\) has commits .+?'s head \(([0-9a-f]{8})\) does not contain: someone pushed/.exec(outcome);
 if (foreign !== null) return { kind: "foreign", here: foreign[1], prHead: foreign[2] };
 const conflict = /^rebase merge conflicts: the worktree \(([0-9a-f]{8})\) and .+?'s head \(([0-9a-f]{8})\)/.exec(outcome);
 return conflict === null ? null : { kind: "conflict", here: conflict[1], prHead: conflict[2] };
}

/**
 * The probes a failed run names on its `FAILED: a.mjs · b.mjs` line (the
 * seelite runner's summary). Empty when there is no such line or any name
 * is not a plain probe file name, so the caller falls back to the full suite.
 */
export function parseFailedProbes(stdout: string): string[] {
 const line = stdout.match(/^FAILED: (.+)$/m)?.[1];
 if (line === undefined) return [];
 const names = line.split("·").map((n) => n.trim()).filter(Boolean);
 return names.length > 0 && names.every((n) => PROBE_FILE.test(n)) ? names : [];
}

const FAILED_STEP = /^[\w.:-]+$/;

export function parseFailedSteps(stdout: string): string[] {
 const line = /^FAILED: (.+)$/m.exec(stdout)?.[1];
 if (line === undefined) return [];
 const names = line.split("·").map((n) => n.trim()).filter(Boolean);
 return names.length > 0 && names.every((n) => FAILED_STEP.test(n)) ? names : [];
}

const lastErrorLine = (stdout: string): string | undefined =>
 stdout.split("\n").map((l) => l.trim()).filter((l) => /^(?:error|\w*Error):\s/.test(l)).at(-1);

export function parkedProbeNames(outcome: string): string[] {
 const failed = parseFailedProbes(outcome);
 if (failed.length > 0) return failed;
 const summary = /^failing: (.+)$/m.exec(outcome)?.[1];
 return (summary?.split(" · ") ?? []).flatMap(entry => {
  const name = /^(\S+) \(/.exec(entry)?.[1];
  return name && PROBE_FILE.test(name) ? [name] : [];
 });
}

const PROBE_HEADER = /^(ok|FAIL|warn) +([\w.-]+\.m?js) \([^)]*\)(?: exit=(?:-?\d+|killed:[\w]+) (\w+))?/;

/** How a failed probe failed, as the runner's header and the probe's own output say. */
export interface FailedProbeRun {
 /** The runner's failure kind (`assert`, `crash`, …); null when the header names none. */
 kind: string | null;
 /** The names of the checks it failed, without their run-specific detail. */
 checks: Set<string>;
}

/**
 * The failed probes of a run, by the seelite runner's layout: a
 * `FAIL <file> (<n>s) exit=<code> <kind> …` header, then the probe's own
 * output indented under `│`, where a failed check reads
 * `FAIL  <check> — <detail>`. The detail carries run-specific values, so only
 * the check's name is kept. A probe that names no failed check (a crash, a
 * timeout) has an empty set.
 */
export function parseFailedChecks(stdout: string): Map<string, FailedProbeRun> {
 const out = new Map<string, FailedProbeRun>();
 let current: FailedProbeRun | null = null;
 for (const line of stdout.split("\n")) {
  const header = PROBE_HEADER.exec(line);
  if (header !== null) {
   current = null;
   if (header[1] === "FAIL" && PROBE_FILE.test(header[2])) {
    current = { kind: header[3] ?? null, checks: new Set() };
    out.set(header[2], current);
   }
   continue;
  }
  const check = /^\s*│\s*FAIL\s+(.+?)(?:\s+—\s.*)?$/.exec(line);
  if (check !== null && current !== null) current.checks.add(check[1].trim());
 }
 return out;
}

/** The branch still conflicts with its base after every base merge pass it gets. */
export function baseConflictOutcome(r: { repo: string; pr: number; base: string; passes: number }): string {
 return `${changeRequestLabel(r.repo, r.pr)} conflicts with ${r.base} again after ${r.passes} base merge pass(es) — the base keeps moving under it; resolving it is the principal's call`;
}

/**
 * The probes a run selected (the seelite selector lists them, indented, after
 * `selected: <n>`, a semantic pick with ` (p=0.750)` after the name) that
 * had not passed when it stopped: no `ok` or `warn` line from the runner.
 * Failed and never-started ones alike. Empty, so the caller falls back to
 * the full suite, when the output names no selection or a listing shorter
 * than the count it announced (a run killed while printing it): a narrowed
 * retry must never certify probes that were not listed.
 */
export function unfinishedProbes(stdout: string): string[] {
 const lines = stdout.split("\n");
 const at = lines.findIndex((l) => /^selected: \d+$/.test(l));
 if (at < 0) return [];
 const count = Number(lines[at].slice("selected: ".length));
 const selected: string[] = [];
 for (const line of lines.slice(at + 1)) {
  const m = /^ {2}([\w.-]+\.m?js)(?: \(p=[\d.]+\))?$/.exec(line);
  if (m === null) break;
  if (!PROBE_FILE.test(m[1])) return [];
  selected.push(m[1]);
 }
 if (selected.length !== count) return [];
 const passed = new Set<string>();
 for (const line of lines) {
  const m = /^(ok|warn) +([\w.-]+\.m?js) \(/.exec(line);
  if (m !== null) passed.add(m[2]);
 }
 return selected.filter((n) => !passed.has(n));
}

/** Sage rounds ran out with blockers or majors still open. */
export function reviewCapOutcome(r: { repo: string; blockers: number; majors: number; round: number; pr: number }): string {
 return `${r.blockers} blocker(s) and ${r.majors} major(s) remain after ${r.round} sage round(s) on ${changeRequestLabel(r.repo, r.pr)} — good-enough is the principal's call (design §4/§7)`;
}

/** Sage rounds ran out and the head moved after the last one. */
export function reviewCapHeadMovedOutcome(r: { repo: string; rounds: number; pr: number }): string {
 return `review cap reached: ${r.rounds} sage round(s) on ${changeRequestLabel(r.repo, r.pr)} and the head moved since the last one — a further round is the principal's call (design §4)`;
}

/** The head-moved variant alone: the last sage round read an earlier head. */
export const REVIEW_CAP_HEAD_MOVED_OUTCOME = /^review cap reached: \d+ sage round\(s\) on (?:PR #|MR !)\d+ and the head moved since the last one/;

export const REVIEW_CAP_OUTCOME = /^(?:\d+ blocker\(s\) and \d+ major\(s\) remain after \d+ sage round\(s\)|review cap reached: )/;

/** The node that settles the review gate a GitLab change request must pass (ranger issue #97, "Review"). */
export const GITLAB_REVIEW_GATE_NODE = "Settle the review gate a ranger-built GitLab MR must pass before ranger merges it (ranger#96)";

/**
 * A GitLab change request held before its first review: ranger has no review
 * gate there until that node's build lands, and never readies or merges an
 * unreviewed one.
 */
export function gitlabReviewHoldOutcome(r: { repo: string; pr: number }): string {
 return `awaiting review: ${changeRequestLabel(r.repo, r.pr)} has no review gate on GitLab yet, so ranger holds it here and never merges it unreviewed — waiting on *${GITLAB_REVIEW_GATE_NODE}*`;
}

export const GITLAB_REVIEW_HOLD_OUTCOME = /^awaiting review: MR !\d+ has no review gate on GitLab yet/;

export type ProbeFailureClass = "infrastructure" | "assertion" | "unknown";

const printedAnAssertion = (stdout: string): boolean => {
 let discounted = false;
 for (const line of stdout.split("\n")) {
  const header = PROBE_HEADER.exec(line);
  if (header !== null) {
   discounted = header[1] === "warn" || (header[1] === "FAIL" && (header[3] === "crash" || header[3] === "killed"));
  } else if (/^(?:PAGEERROR|SHADERERROR) |failed by kind:.*\b(?:assert|pageerror) \d+/.test(line) || (!discounted && /^\s*│\s*FAIL\s/.test(line))) {
   return true;
  }
 }
 return false;
};

/**
 * Classify all attempts: a timeout must not erase an earlier assertion. A check
 * printed under a probe the runner reports as crashed or killed is that probe's
 * dying output, and a quarantined probe's `warn` block does not gate, so neither
 * makes an assertion (node #474).
 */
export function probeFailureClass(runs: readonly { code: number; stdout: string; stderr: string }[]): ProbeFailureClass {
 const failed = runs.filter((run) => run.code !== 0);
 if (failed.length === 0) return "unknown";
 const kinds = failed.flatMap((run) => [...parseFailedChecks(run.stdout).values()]);
 if (kinds.some((run) => run.kind === "assert" || run.kind === "pageerror") || failed.some((run) => printedAnAssertion(run.stdout))) {
  return "assertion";
 }
 return failed.every((run) => {
  if (run.code < 0 || (run.code >= 129 && run.code <= 192)) return true;
  const failures = [...parseFailedChecks(run.stdout).values()];
  return failures.length > 0 && failures.every((failure) => failure.kind === "crash" || failure.kind === "killed");
 }) ? "infrastructure" : "unknown";
}

/**
 * The failed probes a worker may fix, all or none: every failed probe the
 * merge base does not share is named, ended as an assertion or a page error
 * at the head, in a run classed as an assertion failure, and was checked at
 * the merge base. One crash, kill, timeout, unprinted kind or unconfirmed base
 * among them leaves the whole failure the principal's (null `base`: no base
 * check ran); the base-red ones the gate already waives.
 */
export function branchFixableProbes(
 runs: readonly { code: number; stdout: string; stderr: string }[],
 failed: readonly string[],
 base: { red: readonly string[]; unconfirmed: readonly string[] } | null,
): string[] {
 const last = runs.at(-1);
 if (last === undefined || base === null || failed.length === 0 || probeFailureClass(runs) !== "assertion") return [];
 const kinds = parseFailedChecks(last.stdout);
 const own = failed.filter((n) => !base.red.includes(n));
 const fixable = (n: string) =>
  PROBE_FILE.test(n) && !base.unconfirmed.includes(n) && ["assert", "pageerror"].includes(kinds.get(n)?.kind ?? "");
 return own.length > 0 && own.every(fixable) ? own : [];
}

/** Explicit classes survive outcome truncation. Legacy signal-only parks can retry. */
export function infrastructureProbeHead(outcome: string): string | null {
 const head = /^browser probes failed twice at ([0-9a-f]{8}) on (?:PR #|MR !)\d+ \(exit (-?\d+)\)/.exec(outcome);
 if (head === null) return null;
 const classification = /^probe failure class: (\w+)$/m.exec(outcome)?.[1];
 if (classification !== undefined) {
  if (classification !== "infrastructure") return null;
  const fullHead = /^probe failure head: ([0-9a-f]{40})$/m.exec(outcome)?.[1];
  return fullHead?.startsWith(head[1]) ? fullHead : null;
 }
 const code = Number(head[2]);
 return parseFailedProbes(outcome).length === 0 && (code < 0 || (code >= 129 && code <= 192)) ? head[1] : null;
}

/**
 * The probe tier failed twice. The failed names go on their own `FAILED:`
 * line ahead of the output's tail: the journal keeps 400 characters of an
 * outcome, and a tail that ends the run's output cuts the runner's own line.
 */
export function probesFailedOutcome(r: {
 repo: string;
 sha: string;
 pr: number;
 exit: number;
 failed: string[];
 failureClass?: ProbeFailureClass;
 /** The failed probes that fail at the merge base too (the rest are this branch's). */
 redOnBase?: string[];
 /** `probeFailureSummary` of the run: each failed probe's kind and checks, ahead of the tail. */
 summary?: string[];
 tail: string;
}): string {
 const names = r.failed.filter((n) => PROBE_FILE.test(n));
 const onBase = (r.redOnBase ?? []).filter((n) => PROBE_FILE.test(n));
 const summary = r.summary ?? [];
 return [
  `browser probes failed twice at ${r.sha.slice(0, 8)} on ${changeRequestLabel(r.repo, r.pr)} (exit ${r.exit})`,
  ...(r.failureClass === undefined ? [] : [`probe failure class: ${r.failureClass}`]),
  ...(r.failureClass === undefined ? [] : [`probe failure head: ${r.sha}`]),
  ...(names.length > 0 ? [`FAILED: ${names.join(" · ")}`] : []),
  ...(onBase.length > 0 ? [`red on the merge base too: ${onBase.join(" · ")}`] : []),
  // After the names and the base line, and capped: the row keeps 400 characters of the outcome.
  ...(summary.length > 0 ? [`failing: ${summary.join(" · ")}`.slice(0, 160)] : []),
  r.tail,
 ].join("\n");
}

export const PROBES_FAILED_OUTCOME = /^browser probes failed twice\b/;

export function testsFailedOutcome(r: { command: string; after: string; exit: string; names: readonly string[]; tail: string }): string {
 return `tests (${r.command}) failed ${r.after} (${r.exit})${r.names.length > 0 ? ` — failing: ${r.names.join("; ")}` : " — failing test names unavailable"} — output tail: ${r.tail}`;
}

export const TESTS_FAILED_OUTCOME = /^tests \([^\r\n]*\) failed /;

export function isGateFailedOutcome(outcome: string): boolean {
 const firstLine = outcome.split("\n", 1)[0];
 return [PROBES_FAILED_OUTCOME, MERGE_GATE_PROBES_FAILED_OUTCOME, TESTS_FAILED_OUTCOME].some(pattern => pattern.test(firstLine));
}

/** At most this many probes are named in a summary, each in at most this many characters. */
const SUMMARY_PROBES = 20;
const SUMMARY_LINE = 300;

/**
 * A failed probe run, named (node #107): each failed probe with its failure
 * kind and the checks it failed, for the head of a PR record or journal line.
 * A tail of the output can hold only passing probes (2026-10-05: seelite
 * #702's record reached 113/114 and omitted the failing check). A run that
 * stopped before naming failures lists the selected probes it had not passed;
 * one that names nothing ranger reads says so rather than guessing. Empty on
 * a passing run.
 */
export function probeFailureSummary(stdout: string, exit: number): string[] {
 if (exit === 0) return [];
 const runs = parseFailedChecks(stdout);
 const names = [...new Set([...runs.keys(), ...parseFailedProbes(stdout), ...parseFailedSteps(stdout)])];
 if (names.length === 0) {
  const unfinished = unfinishedProbes(stdout);
  if (unfinished.length > 0) {
   return [`stopped (exit ${exit}) before passing ${unfinished.slice(0, SUMMARY_PROBES).join(", ")}`.slice(0, SUMMARY_LINE)];
  }
  const error = lastErrorLine(stdout);
  return error === undefined
   ? [`names unavailable: the run (exit ${exit}) printed no failing probe names ranger reads`]
   : [`names unavailable (exit ${exit}); last error: ${error}`.slice(0, SUMMARY_LINE)];
 }
 const lines = names.slice(0, SUMMARY_PROBES).map((name) => {
  const run = runs.get(name);
  const checks = run === undefined || run.checks.size === 0 ? "" : `: ${[...run.checks].join("; ")}`;
  return `${name} (${run?.kind ?? "kind not printed"})${checks}`.slice(0, SUMMARY_LINE);
 });
 return names.length > SUMMARY_PROBES ? [...lines, `and ${names.length - SUMMARY_PROBES} more`] : lines;
}

/**
 * A hook (soma's runtime-policy guard, in practice) stopped a worker session
 * before its first turn. The prompt is rebuilt from the same node and review
 * text on a resume, so a resume stops again: the rule or the text must change
 * first. A park, not a failure: it is no evidence against the node or the
 * worker, so it does not count toward the dead-man.
 */
export function policyBlockedOutcome(r: { pass: string; reason: string; log: string }): string {
 return `policy-blocked: a hook stopped the ${r.pass} before its first turn (${r.reason}) — a resume re-sends the same prompt and stops again; change the rule or the text it matched first (worker log: ${r.log})`;
}

export const POLICY_BLOCKED_OUTCOME = /^policy-blocked: /;

/**
 * The worker reported that the node cannot be done yet: a precondition
 * outside its reach is unmet (cortex#2557: a Myelin export no release
 * carried). Nothing was pushed and no PR opened. A park, not a failure: it is
 * no evidence against the node or the worker, so it does not count toward the
 * dead-man; a resume once the condition holds runs a fresh worker.
 */
export function blockedOutcome(r: { pass: string; reason: string; resume: string; log?: string }): string {
 const resume = r.resume.length > 0 ? r.resume : NO_RESUME_CONDITION;
 return `blocked: ${r.reason}${RESUME_MARK}${resume} (${r.pass}${r.log === undefined ? "" : `; worker log: ${r.log}`})`;
}

export const BLOCKED_OUTCOME = /^blocked: /;

/** Where the worker writes its blocked report, relative to the worktree root. */
export const BLOCKED_REPORT_FILE = ".ranger-blocked.md";

const RESUME_MARK = " — resume condition: ";
export const NO_RESUME_CONDITION = "none given, read the worker log";

/**
 * A blocked outcome's reason and resume condition, as blockedOutcome wrote
 * them (the trailing pass and log dropped), or null for any other outcome.
 */
export function parseBlockedOutcome(outcome: string): { reason: string; resume: string } | null {
 const line = outcome.split("\n")[0].trim();
 if (!BLOCKED_OUTCOME.test(line)) return null;
 const at = line.lastIndexOf(RESUME_MARK);
 const reason = (at === -1 ? line : line.slice(0, at)).replace(BLOCKED_OUTCOME, "");
 const resume = at === -1 ? "" : line.slice(at + RESUME_MARK.length).replace(/ \([^()]*\)$/, "");
 return { reason, resume };
}

/** The merge desk parked an awaiting-merge row on a hard merge-gate failure; `check` is the gate's check name. */
export function mergeGateFailedOutcome(r: { check: string; reason: string }): string {
 return `merge gate failed (${r.check}): ${r.reason}`;
}

export const MERGE_GATE_PROBES_FAILED_OUTCOME = /^merge gate failed \(probes\)/;

/**
 * A merge-gate park on CI alone (node #104): the gate reads CI before the
 * review, base and probe checks, so the row is reconsidered once CI recovers,
 * with every check re-read at the live head.
 */
export const CI_FAILED_PARK_OUTCOME = /^merge gate failed \(ci-green\): /;

/**
 * A red CI the merge desk does not send back to a worker: its CI fix passes
 * are spent, one already ran at this head and found nothing to change, or the
 * rerun it asked for at that head is still running. Still a CI-only park, so
 * CI recovering at the head (a rerun) moves it on. Ranger's words come first:
 * the park keeps 400 characters, and a CI reason can be long.
 */
export function ciNotSentBackOutcome(r: { reason: string; head: string; spent?: number; reran?: boolean; waiting?: boolean }): string {
 const why = r.spent !== undefined
  ? `the CI fix budget is spent (${r.spent} CI fix pass(es) at earlier heads), so ranger stops at ${r.head.slice(0, 8)}; fix it by hand, or rerun CI if it is flaky`
  : r.reran === true
   ? `a CI fix pass at ${r.head.slice(0, 8)} found nothing in the branch to change, and ranger's one rerun of the failed jobs there was red again; fix it by hand`
   : r.waiting === true
    ? `a CI fix pass at ${r.head.slice(0, 8)} found nothing in the branch to change, so ranger asked CI to rerun the failed jobs once and waits on it; a red again at this head parks it`
    : `a CI fix pass at ${r.head.slice(0, 8)} found nothing in the branch to change; rerun CI if it is flaky, or fix it by hand`;
 return mergeGateFailedOutcome({ check: "ci-green", reason: `${why}. ${r.reason}` });
}

/**
 * A CI-only park whose CI recovered at the head while the node carries
 * `ranger:needs-eye` (node #521): the park's CI reason is replaced, so the row
 * reads as recovered rather than as waiting on CI, and the needs-eye hold is
 * named in the row itself.
 */
export function needsEyeCiRecoveredOutcome(r: { head: string }): string {
 return `CI recovered at ${r.head.slice(0, 8)}; the gate passes; this needs the principal's eye (${NEEDS_EYE_LABEL})`;
}

/** A CI-only park that recovered into the needs-eye hold: still watched at the live head (node #521). */
export const NEEDS_EYE_CI_RECOVERED_OUTCOME = /^CI recovered at [0-9a-f]{7,64}; the gate passes; this needs the principal's eye \(ranger:needs-eye\)$/;

/** A session or review that stopped on its substrate's limit (node #45). */
export const SUBSTRATE_CAPPED_OUTCOME = /\bhit its (?:rate|capacity) limit\b/;

/** A worker session's substrate limit: its quota, or the provider's capacity for the model. */
export function substrateCappedOutcome(cap: { substrate: string; reason?: "capacity" }): string {
 return `substrate ${cap.substrate} hit its ${cap.reason === "capacity" ? "capacity" : "rate"} limit`;
}

/** The sweep parked a row whose worker crashed `attempts` times. */
export function crashParkOutcome(r: { attempts: number; released: boolean; assignees: string[] }): string {
 return `parked after ${r.attempts} crash(es); release ${r.released ? "ok" : `refused: ${r.assignees.join(",") || "unclaimed"}`}`;
}

/** A crash park names no failure of its own: the cause is in the last attempt's events. */
export const CRASH_PARK_OUTCOME = /^parked after \d+ crash\(es\); release /;

/** The sweep's event when it respawns a crashed worker: a new attempt begins. */
export function respawnedEvent(attempt: number): string {
 return `respawned (attempt ${attempt})`;
}

const START_FAILURE = "[worker-start] ";
export const FRESH_START_FAILURE = `${START_FAILURE}fresh claim: `;

export function startFailureOutcome(previous: string | null, detail: string, fresh = false): string {
 const retained = (previous ?? "").split(START_FAILURE)[0].trimEnd();
 const latest = `${fresh ? FRESH_START_FAILURE : START_FAILURE}${detail.replace(/\s+/g, " ").slice(0, 400)}`;
 return [retained, latest].filter(Boolean).join("\n");
}

export const RESPAWNED_EVENT = /^respawned \(attempt \d+\)$/;

/** A review waiting out the read-only token's cooldown (ranger#492): the row's outcome and its journal event. */
export function reviewRateLimitOutcome(r: { round: number; until: Date; reason: string; evidence?: string }): string {
 const wait = `sage review round ${r.round} waits until ${r.until.toISOString()} (${r.reason}); a queued resume restarts it and spends no recovery budget`;
 return r.evidence === undefined ? wait : `${wait}: ${r.evidence}`;
}

/** Why a load-queued resume waits (node #297): the park card, `ranger serve` and the queue gate say it the same way. */
export function waitingForQuietHost(host: HostLoadReading, busyLoad?: number): string {
 return `waiting for a quiet host: ${describeLoad(host, busyLoad)}`;
}

/**
 * The supervisor's tests failed and their one busy-host retry ran on a busy
 * host too and failed (node #297), or started on a quiet host, failed, and
 * the host read busy as it ended (node #430): no worker session runs, and a resume is
 * queued that starts once the host is quiet. The wait reason leads, then up
 * to three failing tests: the row keeps 400 characters of an outcome.
 */
export function hostLoadOutcome(r: BusyReading & { what: string; names: string[]; busyLoad?: number }): string {
 const names = r.names.slice(0, 3).map((n) => (n.length > 90 ? `${n.slice(0, 89)}…` : n));
 const failing = names.length > 0 ? `failing: ${names.join("; ")}` : "failing test names unavailable";
 const retry = r.killed === true
  ? "the retry was killed with no failing test while the host was busy"
  : r.startedAt === undefined
   ? "the retry ran on a busy host too and failed"
   : `the retry started on a quiet host (${describeLoad(r.startedAt)}), failed, and the host read busy as it ended`;
 return `${waitingForQuietHost(r, r.busyLoad)} — ${r.what} failed, and ${retry} (${failing}); a resume is queued for when the host is quiet, with no worker session meanwhile`;
}

export const HOST_LOAD_OUTCOME = /^waiting for a quiet host: load [\d.]+ on \d+ cores/;

const PROBE_RAN_AND_FAILED = " ran and failed: ";
const CLOSE_REFUSED_PREFIX = "close refused after merge: ";
const CLOSE_REFUSAL_PART = 600;
const JOURNAL_OUTCOME_MAX = 400;
const CLOSE_REFUSAL_SEPARATOR = ": …";
const CLOSE_REFUSED_JOURNAL_MAX = CLOSE_REFUSED_PREFIX.length + 2 * CLOSE_REFUSAL_PART + CLOSE_REFUSAL_SEPARATOR.length;
const CLOSE_REFUSAL_TESTS = 5;
const CLOSE_REFUSAL_LINE = 90;

export function journalOutcome(outcome: string): string {
 return outcome.slice(0, outcome.startsWith(CLOSE_REFUSED_PREFIX) ? CLOSE_REFUSED_JOURNAL_MAX : JOURNAL_OUTCOME_MAX);
}

export function closeRefusedOutcome(detail: string): string {
 const head = closeRefusalHead(detail);
 const observed = detail.slice(head.length);
 return `${CLOSE_REFUSED_PREFIX}${head.slice(0, CLOSE_REFUSAL_PART)}${observed.length > CLOSE_REFUSAL_PART ? `${CLOSE_REFUSAL_SEPARATOR}${closeRefusalOutput(observed)}` : observed}`;
}

function closeRefusalOutput(output: string): string {
 const failures = [...output.matchAll(/^[ \t]*\(fail\)[^\r\n]*/gm)].slice(0, CLOSE_REFUSAL_TESTS).map(match => match[0].trim());
 if (failures.length === 0) return output.slice(-CLOSE_REFUSAL_PART);
 const count = [...output.matchAll(/^[ \t]*\d+ fail\b[^\r\n]*/gm)].at(-1)?.[0].trim();
 const lines = count === undefined ? failures : [...failures, count];
 return `\n${lines.map(line => line.length > CLOSE_REFUSAL_LINE ? `${line.slice(0, CLOSE_REFUSAL_LINE - 1)}…` : line).join("\n")}`.slice(0, CLOSE_REFUSAL_PART);
}

/** The refusal without the failed probe's output, which is the command's text, not soma's. */
export function closeRefusalHead(text: string): string {
 const at = text.indexOf(PROBE_RAN_AND_FAILED);
 return at === -1 ? text : text.slice(0, at + PROBE_RAN_AND_FAILED.length - 2);
}

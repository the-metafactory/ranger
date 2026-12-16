import { z } from "zod";
import { runCmd, type RunResult } from "./exec.ts";
import { meteredGauge, meteredOpaque, READ_ONLY_TOKEN_SOURCE, SAGE_APP_SOURCE_PREFIX } from "./github-usage.ts";
import { nodeKey } from "./forge-ref.ts";
import { changeRequestRef } from "./forge-text.ts";
import type { SubstrateName } from "./store/schema.ts";
import { DEFAULT_SAGE_LENS_TIMEOUT_SEC, SAGE_REVIEW_WAIT_MS } from "./sage-timeout.ts";
import { runReadRetryingTransient, type TransientRetryOptions } from "./transient.ts";
import { gatedEnv } from "./token-gate.ts";
import { workerHostEnv } from "./worker-env.ts";

/**
 * The implement lane's review round (design §4, node #5 interim): an OFFLINE
 * `sage review` of the draft PR — never bus dispatch (no cortex#1503
 * contention, no DORMANT class, no head-of-line), and never `--post`, which
 * would publish under whichever GitHub login the token belongs to.
 *
 * Sage runs under the map's READ-ONLY token (node #8: reads may run under the
 * principal's read-only credential) in the allow-listed host env: it reads
 * worker-written code, so it never sees the machine write PAT or the Discord
 * token. The supervisor posts the rendered review to the PR itself, under the
 * machine account.
 */

export class ReviewError extends Error {
 override readonly name = "ReviewError";
 constructor(message: string, readonly preflight: SagePreflightFailure | null = null) {
  super(message);
 }
}

export class SageLensFailure extends ReviewError {
 constructor(readonly commitId: string, readonly lenses: { lens: string; failure: string }[]) {
  super(lensFailureMessage(commitId, lenses, "once"));
 }

 repeatedMessage(): string {
  return lensFailureMessage(this.commitId, this.lenses, "twice");
 }
}

function lensFailureMessage(commitId: string, lenses: SageLensFailure["lenses"], attempts: "once" | "twice"): string {
 return lenses.map(({ lens, failure }) => `Sage lens ${lens} did not run ${attempts} at ${commitId}: ${failure}`).join("; ");
}

const FAILED_LENS_SECTION = /^### (.+) — DID NOT RUN\n([\s\S]*?)(?=^### |^---\s*$|(?![\s\S]))/gm;
const LENS_RUNTIME_RATIONALE = /^- \*\*\[important\]\*\* `\(lens (?:output|runtime)\):0` — \*\*[^\n]+\*\*\n {2}([^\n]+)/m;
const LENS_EXECUTION_FAILURE = /^(?:codex|claude|antigravity|pi(?:\.dev)?) (?:substrate timed out(?: after \d+ms)?$|extraction failed \(|extraction recovered JSON but it is not lens-shaped )/;
const FINDINGS_SUMMARY_PREFIX = /^\d+ finding\(s\): \d+ (?:blocker|important|suggestion|nit)(?:, \d+ (?:blocker|important|suggestion|nit))*; $/;

function incompleteLensFailure(verdict: ReviewVerdict): SageLensFailure | null {
 if (verdict.verdict !== "incomplete" || verdict.body.includes("Prior-round surface coverage is unavailable.")) return null;
 const failed = [...verdict.body.matchAll(FAILED_LENS_SECTION)];
 if (failed.length === 0) return null;
 const lenses: SageLensFailure["lenses"] = [];
 for (const [, lens, body] of failed) {
  const rationale = LENS_RUNTIME_RATIONALE.exec(body)?.[1];
  if (rationale === undefined || !LENS_EXECUTION_FAILURE.test(rationale)) return null;
  lenses.push({ lens, failure: rationale });
 }
 const summary = `${lenses.length} lens(es) failed to run: ${lenses.map(({ lens }) => lens).join(", ")}.`;
 if (!verdict.summary.endsWith(summary)) return null;
 const findings = verdict.summary.slice(0, -summary.length);
 if (findings !== "" && !FINDINGS_SUMMARY_PREFIX.test(findings)) return null;
 return new SageLensFailure(verdict.commitId, lenses);
}

export interface ReviewVerdict {
 /** approved | changes-requested | commented (cortex's enum, verbatim). */
 verdict: string;
 summary: string;
 /** The PR head the review read — must equal the SHA ranger pushed. */
 commitId: string;
 blockers: number;
 majors: number;
 nits: number;
 /** The rendered review (stdout before the verdict block). */
 body: string;
}

const preflightFailureSchema = z.object({
 kind: z.enum(["auth", "rate-limit", "transient", "unknown"]),
 http_status: z.number().int().optional(),
 reset_at: z.string().datetime({ offset: true }).optional(),
});

/** Why sage's forge preflight failed, as its SAGE_PREFLIGHT_FAILURE line says (sage#143). */
export interface SagePreflightFailure {
 kind: z.infer<typeof preflightFailureSchema>["kind"];
 httpStatus?: number;
 resetAt?: Date;
}

const PREFLIGHT_FAILURE_LINE = /^SAGE_PREFLIGHT_FAILURE (\{.*\})$/;
const PREFLIGHT_FAILURE_EXIT = 2;

function parsedMarkerOrMalformed(json: string): unknown {
 try {
  return JSON.parse(json);
 } catch (error) {
  if (error instanceof SyntaxError) return undefined;
  throw error;
 }
}

function preflightFailure(result: Pick<RunResult, "code" | "stderr">): SagePreflightFailure | null {
 if (result.code !== PREFLIGHT_FAILURE_EXIT) return null;
 const line = PREFLIGHT_FAILURE_LINE.exec(result.stderr.trimEnd().split("\n").at(-1) ?? "");
 if (line === null) return null;
 const parsed = preflightFailureSchema.safeParse(parsedMarkerOrMalformed(line[1]));
 if (!parsed.success) return null;
 const { kind, http_status: httpStatus, reset_at: resetAt } = parsed.data;
 return {
  kind,
  ...(httpStatus === undefined ? {} : { httpStatus }),
  ...(resetAt === undefined ? {} : { resetAt: new Date(resetAt) }),
 };
}

const markerAllowsRetry = (result: Pick<RunResult, "code" | "stderr">): boolean =>
 (preflightFailure(result)?.kind ?? "transient") === "transient";

const BEST_EFFORT_BUDGET_PROBE_TIMEOUT_MS = 5_000;

async function recordAppWindow(source: string, env: NodeJS.ProcessEnv): Promise<void> {
 try {
  await meteredGauge({ component: "sage-review", source })("gh", ["api", "rate_limit"], { env, timeoutMs: BEST_EFFORT_BUDGET_PROBE_TIMEOUT_MS });
 } catch {
  process.stderr.write(`ranger: GitHub budget reading unavailable for ${source}\n`);
 }
}

export async function sageReview(
 repo: string,
 prNumber: number,
 readOnlyToken: string,
 opts: { command?: string; timeoutMs?: number; lensTimeoutSec?: number; substrate: SubstrateName; antigravityModel?: string; nice?: number; reviewAuthor?: string; tokenSource?: string; retry?: Pick<TransientRetryOptions, "sleep"> },
): Promise<ReviewVerdict> {
 if (opts.substrate === "pi") throw new ReviewError("Pi cannot run reviews");
 if (opts.substrate === "antigravity" && opts.antigravityModel === undefined) throw new ReviewError("an Antigravity review needs its Gemini model named");
 // Ranger posts each round as a PR comment under its machine account, not as
 // a review under the read-only token's login. Naming that account is what lets
 // sage read its own earlier rounds back (sage#134): without it every
 // round is a first round, so sage re-reviews the whole PR, re-raises what it
 // already said, and never scopes a lens to the delta.
 const extra = {
  ...(opts.reviewAuthor === undefined ? {} : { SAGE_REVIEW_AUTHOR_LOGIN: opts.reviewAuthor }),
  ...(opts.antigravityModel === undefined ? {} : { ANTIGRAVITY_MODEL: opts.antigravityModel }),
 };
 const gated = gatedEnv(readOnlyToken, extra, workerHostEnv());
 const source = opts.tokenSource ?? READ_ONLY_TOKEN_SOURCE;
 const app = source.startsWith(SAGE_APP_SOURCE_PREFIX);
 try {
  const args = ["review", nodeKey(repo, prNumber), "--emit-verdict-block"];
  args.push("--substrate", opts.substrate);
  args.push("--timeout", String(opts.lensTimeoutSec ?? DEFAULT_SAGE_LENS_TIMEOUT_SEC));
  const run: typeof runCmd = async (bin, args, options) => {
   const result = await runCmd(bin, args, options);
   if (!app) return result;
   return { ...result, stdout: result.stdout.replaceAll(readOnlyToken, "[credential]"), stderr: result.stderr.replaceAll(readOnlyToken, "[credential]") };
  };
  if (app) await recordAppWindow(source, gated.env);
  const metered = meteredOpaque({ component: "sage-review", source }, run);
  const result = await runReadRetryingTransient(
   opts.command ?? process.env.RANGER_SAGE_CMD ?? "sage",
   args,
   {
    env: gated.env,
    timeoutMs: opts.timeoutMs ?? SAGE_REVIEW_WAIT_MS,
    processGroup: true,
    ...(opts.nice === undefined ? {} : { nice: opts.nice }),
   },
   // A verdict is never retried, whatever its text says; only a failed run
   // with no verdict block whose error is GitHub-side.
   {
    ...opts.retry,
    runner: metered,
    isTransient: (r) => preflightFailure(r)?.kind === "transient",
    shouldRetry: (r) => !hasVerdictBlock(r.stdout) && markerAllowsRetry(r),
   },
  );
  // sage exits 1 on a changes-requested verdict, after printing the review
  // and its verdict block (sage src/cli/index.ts) — that is a verdict, not a
  // failure. Any other non-zero exit, or exit 1 without that verdict, is.
  if (result.code !== 0) {
   let verdict: ReviewVerdict | undefined;
   if (result.code === 1 || result.code === 2) {
    try {
     verdict = parseVerdictBlock(result.stdout);
    } catch {
     verdict = undefined;
    }
   }
   if (result.code === 1 && verdict?.verdict === "changes-requested") return verdict;
   if (result.code === 2 && verdict !== undefined) {
    const incomplete = incompleteLensFailure(verdict);
    if (incomplete !== null) throw incomplete;
   }
   throw new ReviewError(
    `sage review ${repo}${changeRequestRef(repo, prNumber)} exited ${result.code}: ${(result.stderr || result.stdout).trim().slice(-400)}`,
    preflightFailure(result),
   );
  }
  const verdict = parseVerdictBlock(result.stdout);
  if (verdict.verdict === "incomplete") throw new ReviewError("sage review returned an incomplete verdict without failure exit status");
  return verdict;
 } finally {
  if (app) await recordAppWindow(source, gated.env);
  gated.cleanup();
 }
}

/** True when stdout carries a ```json fence — the shape of sage's verdict block. */
function hasVerdictBlock(stdout: string): boolean {
 return /```json\s*\n[\s\S]*?\n```/.test(stdout);
}

/**
 * Parse sage's terminal ```json verdict block (sage#83 contract: the LAST
 * json fence in stdout). Everything before it is the rendered review.
 */
export function parseVerdictBlock(stdout: string): ReviewVerdict {
 const fence = /```json\s*\n([\s\S]*?)\n```/g;
 let last: RegExpExecArray | null = null;
 for (let m = fence.exec(stdout); m !== null; m = fence.exec(stdout)) last = m;
 if (last === null) {
  throw new ReviewError("sage output carries no ```json verdict block");
 }
 let block: Record<string, unknown>;
 try {
  block = JSON.parse(last[1]) as Record<string, unknown>;
 } catch {
  throw new ReviewError("sage verdict block is not valid JSON");
 }
 const findings = (block.findings ?? {}) as Record<string, unknown>;
 const count = (v: unknown, name: string): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
   throw new ReviewError(`sage verdict block: findings.${name} is not a count`);
  }
  return v;
 };
 if (typeof block.commit_id !== "string" || block.commit_id.length === 0) {
  throw new ReviewError("sage verdict block has no commit_id");
 }
 return {
  verdict: String(block.verdict ?? ""),
  summary: String(block.summary ?? ""),
  commitId: block.commit_id,
  blockers: count(findings.blockers, "blockers"),
  majors: count(findings.majors, "majors"),
  nits: count(findings.nits, "nits"),
  body: stdout.slice(0, last.index).trim(),
 };
}

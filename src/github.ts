import { z } from "zod";
import { OperationFailure, type OperationOutcome } from "./operation-outcome.ts";
import { forgeOutcome } from "./transient.ts";
import { createSign } from "node:crypto";
import type { ChangeRequest, MergeState, MergeOutcome, RebaseOutcome, CiFailedRun, CiPurpose, CiVerdict, CommentReaction, IssueComment, LabeledIssue, OperatorPushRange } from "./forge.ts";
import { githubCiVerdict } from "./github-ci.ts";
import { runReadRetryingTransient } from "./transient.ts";
import { writeEnv } from "./identity.ts";
import { GitHubApiBaseUrlSchema } from "./github-api-base.ts";
import { explicitMethod, hasRequestBody, meteredGh, WRITE_TOKEN_SOURCE } from "./github-usage.ts";

/**
 * The implement lane's pull-request surface (design §4, #23): every call is a
 * `gh api` REST request under the machine account's write token, isolated from
 * the keyring (`writeEnv`). The supervisor calls these; the worker session
 * never does — it holds no credential.
 */

export class GitHubError extends OperationFailure {
 override readonly name = "GitHubError";
 constructor(message: string, outcome?: OperationOutcome) {
  super(outcome ?? { kind: "unknown", operation: "forge-response", evidence: message, action: "inspect the forge response before resuming" });
  this.message = message;
 }
}

const GH_TIMEOUT_MS = 60_000;

const APP_INSTALLATION_SOURCE = "github-app-installation";

/** A plain GET is safe to repeat; anything with a body or another method is not. */
export function isReadRequest(args: string[]): boolean {
 return !hasRequestBody(args) && (explicitMethod(args) ?? "GET").toUpperCase() === "GET";
}

export interface CheckRun {
 id: number;
 name: string;
 status: string;
 conclusion: string | null;
}

export interface WorkflowRun extends CheckRun {
 workflowId: number;
 event: string;
 attempt: number;
}

export interface CommitStatus {
 id: number;
 context: string;
 state: string;
}

/** One `gh api` request; its trimmed stdout. */
async function ghApiText(token: string, args: string[], label: string, acceptError?: (status: number, response: string) => boolean, source = WRITE_TOKEN_SOURCE): Promise<string> {
 const gated = writeEnv(token, { GH_ENTERPRISE_TOKEN: token, GITHUB_ENTERPRISE_TOKEN: token });
 try {
  const metered = meteredGh({ component: "forge-port", source });
  const options = { env: gated.env, timeoutMs: GH_TIMEOUT_MS };
  // Reads retry a transient GitHub error; writes run once (a timed-out POST may have landed).
  const result = isReadRequest(args)
   ? await runReadRetryingTransient("gh", ["api", ...args], options, { runner: metered })
   : await metered("gh", ["api", ...args], options);
  const status = Number(/^HTTP\/\S+ (\d{3})\b/m.exec(result.stdout)?.[1]);
  if (acceptError?.(status, result.stdout)) return "";
  if (result.code !== 0) {
   throw new GitHubError(
    `${label} failed (gh api, exit ${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 400)}`,
    forgeOutcome(result, label),
   );
  }
  return result.stdout.trim();
 } finally {
  gated.cleanup();
 }
}

async function ghApi(
 token: string,
 args: string[],
 label: string,
 source = WRITE_TOKEN_SOURCE,
): Promise<unknown> {
 const raw = await ghApiText(token, args, label, undefined, source);
 if (raw.length === 0) return null;
 try {
  return JSON.parse(raw) as unknown;
 } catch {
  throw new GitHubError(`${label}: unparseable JSON from gh api`);
 }
}

function toChangeRequest(raw: unknown): ChangeRequest {
 const r = raw as Record<string, unknown>;
 const head = (r.head ?? {}) as Record<string, unknown>;
 const base = (r.base ?? {}) as Record<string, unknown>;
 const user = (r.user ?? {}) as Record<string, unknown>;
 const mergedBy = (r.merged_by ?? null) as Record<string, unknown> | null;
 return {
  iid: Number(r.number),
  state: r.merged === true || (typeof r.merged_at === "string" && r.merged_at.length > 0) ? "merged" : r.state === "closed" ? "closed" : "open",
  draft: r.draft === true,
  title: String(r.title ?? ""),
  body: String(r.body ?? ""),
  headRef: String(head.ref ?? ""),
  headSha: String(head.sha ?? ""),
  baseRef: String(base.ref ?? ""),
  mergeState: githubMergeState(r.mergeable, r.mergeable_state),
  mergeDetail: githubMergeState(r.mergeable, r.mergeable_state) === "pending" ? "GitHub is still computing mergeability" : `mergeable=${typeof r.mergeable === "boolean" ? r.mergeable : null}, state=${String(r.mergeable_state ?? "unknown")}`,
  ...(githubMergeState(r.mergeable, r.mergeable_state) === "pending" ? { mergeabilityComputing: true as const } : {}),
  mergeCommitSha:
   typeof r.merge_commit_sha === "string" ? r.merge_commit_sha : null,
  mergedBy: mergedBy === null ? null : String(mergedBy.login ?? ""),
  webUrl: String(r.html_url ?? ""),
  author: String(user.login ?? ""),
 };
}

/** The newest PR (any state) whose head is `branch` in `repo` — the F2 resume anchor. */
export async function findPrByHead(
 repo: string,
 branch: string,
 token: string,
): Promise<ChangeRequest | null> {
 const owner = repo.split("/")[0];
 const raw = await ghApi(
  token,
  [
   `repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=10`,
  ],
  `find PR for ${branch}`,
 );
 const list = Array.isArray(raw) ? raw : [];
 if (list.length === 0) return null;
 const prs = list.map(toChangeRequest).sort((a, b) => b.iid - a.iid);
 return prs[0];
}

/** Full PR state, including mergeability (list responses omit it). */
export async function getPr(
 repo: string,
 number: number,
 token: string,
): Promise<ChangeRequest> {
 return toChangeRequest(
  await ghApi(token, [`repos/${repo}/pulls/${number}`], `read PR #${number}`),
 );
}

export async function createDraftPr(
 repo: string,
 pr: { head: string; base: string; title: string; body: string },
 token: string,
): Promise<ChangeRequest> {
 return toChangeRequest(
  await ghApi(
   token,
   [
    `repos/${repo}/pulls`,
    "--method",
    "POST",
    "-f",
    `head=${pr.head}`,
    "-f",
    `base=${pr.base}`,
    "-f",
    `title=${pr.title}`,
    "-f",
    `body=${pr.body}`,
    "-F",
    "draft=true",
   ],
   `open draft PR for ${pr.head}`,
  ),
 );
}

export async function updatePrBody(
 repo: string,
 number: number,
 body: string,
 token: string,
): Promise<void> {
 await ghApi(
  token,
  [`repos/${repo}/pulls/${number}`, "--method", "PATCH", "-f", `body=${body}`],
  `update PR #${number} body`,
 );
}

/** Mark a draft ready for review (REST has no verb for it; GraphQL does). */
export async function markReady(
 repo: string,
 pr: ChangeRequest,
 token: string,
): Promise<void> {
 if (!pr.draft) return;
 const raw = (await ghApi(
  token,
  [`repos/${repo}/pulls/${pr.iid}`, "--jq", "{node_id: .node_id}"],
  `read PR #${pr.iid} node id`,
 )) as { node_id?: string } | null;
 const nodeId = raw?.node_id;
 if (typeof nodeId !== "string" || nodeId.length === 0) {
  throw new GitHubError(`PR #${pr.iid} has no node id`);
 }
 await ghApi(
  token,
  [
   "graphql",
   "-f",
   "query=mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }",
   "-f",
   `id=${nodeId}`,
  ],
  `mark PR #${pr.iid} ready`,
 );
}

/** The squash commit title ranger sends — the exact text the merge desk guards (node #128). */
export function squashTitle(title: string, number: number): string {
 return `${title} (#${number})`;
}

/**
 * Squash-merge a PR, pinned to the head SHA the gate passed: GitHub refuses
 * the merge if the head moved in between (409), so ranger never merges a
 * commit its gate did not see. Any refusal throws, so a return is a merge.
 */
export async function mergePr(
 repo: string,
 number: number,
 sha: string,
 title: string,
 token: string,
): Promise<MergeOutcome> {
 await ghApi(
  token,
  [
   `repos/${repo}/pulls/${number}/merge`,
   "--method",
   "PUT",
   "-f",
   "merge_method=squash",
   "-f",
   `sha=${sha}`,
   "-f",
   `commit_title=${squashTitle(title, number)}`,
  ],
  `merge PR #${number}`,
 );
 return { status: "merged" };
}

export async function deleteBranch(repo: string, branch: string, token: string): Promise<void> {
 await ghApiText(
  token,
  [`repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, "--method", "DELETE", "--include"],
  `delete branch ${branch}`,
  (status, response) => {
   if (status === 404) return true;
   if (status !== 422) return false;
   try {
    const body = JSON.parse(response.replace(/^[\s\S]*?\r?\n\r?\n/, "")) as { message?: unknown } | null;
    return body?.message === "Reference does not exist";
   } catch { return false; }
  },
 );
}

/**
 * Re-run the failed jobs of a red head (node #521). A check run's id is its job
 * id, and GitHub's job rerun starts a new attempt on the same check run, so the
 * next CI read finds it queued or running. Only a job concluded `failure` is
 * asked for: a cancelled or timed-out job is no code's fault. Returns how many
 * jobs the request covers; a refusal throws.
 */
export async function rerunFailedJobs(repo: string, runs: CiFailedRun[], token: string): Promise<number> {
 const failed = runs.filter((run) => run.conclusion === "failure");
 for (const run of failed) {
  await ghApiText(token, [`repos/${repo}/actions/jobs/${run.id}/rerun`, "--method", "POST"], `rerun job ${run.id}`);
 }
 return failed.length;
}

/** The same bounded wait shape as the GitLab port; injectable for port tests. */
export interface UpdateBranchWait {
 polls: number;
 intervalMs: number;
 sleep: (ms: number) => Promise<void>;
}
const UPDATE_BRANCH_WAIT: UpdateBranchWait = { polls: 2, intervalMs: 1_500, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/**
 * Merge the base into a behind PR, pinned to the gated head. Never merges the
 * PR itself. Attribute a moved head only to a two-parent merge of that head
 * with a commit reachable from the base; any other push fails closed.
 */
export async function rebasePr(
 repo: string,
 number: number,
 sha: string,
 token: string,
 wait: UpdateBranchWait = UPDATE_BRANCH_WAIT,
): Promise<RebaseOutcome> {
 const before = await getPr(repo, number, token);
 if (before.headSha !== sha) {
  return { status: "unconfirmed", reason: `the head of PR #${number} moved from ${sha.slice(0, 8)} to ${before.headSha.slice(0, 8)} before ranger asked for a branch update` };
 }
 const gated = writeEnv(token);
 let response;
 try {
  response = await meteredGh({ component: "forge-port", source: WRITE_TOKEN_SOURCE })("gh", ["api", `repos/${repo}/pulls/${number}/update-branch`, "--method", "PUT", "-f", `expected_head_sha=${sha}`, "--include"], { env: gated.env, timeoutMs: GH_TIMEOUT_MS });
 } finally {
  gated.cleanup();
 }
 const http = /^HTTP\/\S+ (\d{3})[^\r\n]*[\s\S]*?\r?\n\r?\n([\s\S]*)$/.exec(response.stdout);
 const status = Number(http?.[1]);
 if (status === 422) {
  let message = "GitHub declined the branch update (HTTP 422)";
  try {
   const body = JSON.parse(http?.[2] ?? "") as { message?: unknown };
   if (typeof body.message === "string") message = body.message.slice(0, 400);
  } catch { return { status: "unconfirmed", reason: message }; }
  return { status: "unconfirmed", reason: message };
 }
 if (response.code !== 0 || status !== 202) {
  throw new GitHubError(`update PR #${number} branch failed (expected HTTP 202, got ${status || "no status"}, exit ${response.code}): ${(response.stderr || response.stdout).trim().slice(0, 400)}`);
 }
 for (let poll = 0; poll < wait.polls; poll++) {
  await wait.sleep(wait.intervalMs);
  const after = await getPr(repo, number, token);
  if (after.headSha === sha) continue;
  const unconfirmed: RebaseOutcome = { status: "unconfirmed", reason: `the head of PR #${number} moved from ${sha.slice(0, 8)} to ${after.headSha.slice(0, 8)}, but GitHub does not confirm a merge of the gated head with the base: not counted as the branch update` };
  if (after.baseRef !== before.baseRef || !after.headSha || !before.baseRef) return unconfirmed;
  const commit = await ghApi(token, [`repos/${repo}/commits/${encodeURIComponent(after.headSha)}`], `read updated PR #${number} commit`) as { sha?: unknown; parents?: { sha?: unknown }[] } | null;
  if (commit?.sha !== after.headSha || !Array.isArray(commit.parents) || commit.parents.length !== 2 || commit.parents[0]?.sha !== sha) return unconfirmed;
  const parent = commit.parents[1]?.sha;
  if (typeof parent !== "string" || parent.length === 0) return unconfirmed;
  const comparison = await ghApi(token, [`repos/${repo}/compare/${encodeURIComponent(before.baseRef)}...${encodeURIComponent(parent)}`], `check updated PR #${number} base parent`) as { status?: unknown } | null;
  if (comparison?.status !== "identical" && comparison?.status !== "behind") return unconfirmed;
  return { status: "head-moved", headSha: after.headSha, requested: true };
 }
 return { status: "pending", reason: `GitHub is still updating PR #${number} after ${wait.polls} checks`, requested: true };
}

export async function issueLabels(
 repo: string,
 number: number,
 token: string,
): Promise<string[]> {
 const raw = await ghApi(
  token,
  [`repos/${repo}/issues/${number}/labels?per_page=100`],
  `labels of #${number}`,
 );
 return (Array.isArray(raw) ? raw : []).map((l) =>
  String((l as Record<string, unknown>).name ?? ""),
 );
}

const GITHUB_ISSUE_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)$/;

/** The repo and number a github.com issue or pull URL names; null for any other URL. */
export function issueInUrl(url: string): { repo: string; number: number } | null {
 const match = GITHUB_ISSUE_URL.exec(url);
 if (match === null) return null;
 const [, repo, issue] = match;
 return { repo, number: Number(issue) };
}

/** Where an issue lives now: GitHub answers a transferred issue's old URL with its new home. */
export async function issueHome(
 repo: string,
 number: number,
 token: string,
): Promise<{ repo: string; number: number }> {
 const raw = await ghApi(token, [`repos/${repo}/issues/${number}`], `issue #${number}`) as { html_url?: unknown } | null;
 const home = typeof raw?.html_url === "string" ? issueInUrl(raw.html_url) : null;
 if (home === null) throw new GitHubError(`issue #${number} on ${repo} has no valid html_url`);
 return home;
}

export async function issueCreatedAt(
 repo: string,
 number: number,
 token: string,
): Promise<string> {
 const raw = await ghApi(token, [`repos/${repo}/issues/${number}`], `issue #${number}`) as { created_at?: unknown } | null;
 const at = raw?.created_at;
 if (typeof at !== "string" || Number.isNaN(Date.parse(at))) throw new Error(`issue #${number} on ${repo} has no valid created_at`);
 return at;
}

export async function checkRunsFor(
 repo: string,
 sha: string,
 token: string,
): Promise<CheckRun[]> {
 const pages = (await ghApi(
  token,
  [`repos/${repo}/commits/${sha}/check-runs?filter=latest&per_page=100`, "--paginate", "--slurp"],
  `check runs for ${sha.slice(0, 8)}`,
 )) as { check_runs: unknown[] }[];
 if (!Array.isArray(pages) || pages.some((p) => !Array.isArray(p.check_runs))) {
  throw new GitHubError("invalid check runs response");
 }
 return pages.flatMap((p) => p.check_runs).map((c) => {
  const r = c as Record<string, unknown>;
  return {
   id: Number(r.id),
   name: String(r.name ?? ""),
   status: String(r.status ?? ""),
   conclusion: typeof r.conclusion === "string" ? r.conclusion : null,
  };
 });
}

/** Workflow runs expose queued workflows before their job check runs exist. */
export async function workflowRunsFor(repo: string, sha: string, token: string): Promise<WorkflowRun[]> {
 const pages = await ghApi(token,
  [`repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`, "--paginate", "--slurp"],
  `workflow runs for ${sha.slice(0, 8)}`,
 ) as { total_count: number; workflow_runs: Record<string, unknown>[] }[];
 if (!Array.isArray(pages) || pages.some((p) => !Array.isArray(p.workflow_runs) || !Number.isSafeInteger(p.total_count) || p.total_count >= 1000)) {
  throw new GitHubError("invalid or search-limited workflow runs response");
 }
 const latest = new Map<string, WorkflowRun>();
 for (const r of pages.flatMap((p) => p.workflow_runs)) {
  if (r.head_sha !== sha) throw new GitHubError("workflow head differs from requested SHA");
  const run: WorkflowRun = {
   id: Number(r.id), name: String(r.name ?? ""), status: String(r.status ?? ""),
   conclusion: typeof r.conclusion === "string" ? r.conclusion : null,
   workflowId: Number(r.workflow_id), event: String(r.event ?? ""), attempt: Number(r.run_attempt),
  };
  const key = `${run.workflowId}:${run.event}`;
  if (!latest.has(key) || latest.get(key)!.id < run.id) latest.set(key, run);
 }
 return [...latest.values()];
}

/** Combined status pages contain the current status of each external CI context. */
export async function commitStatusesFor(repo: string, sha: string, token: string): Promise<CommitStatus[]> {
 const pages = await ghApi(token,
  [`repos/${repo}/commits/${sha}/status?per_page=100`, "--paginate", "--slurp"],
  `commit statuses for ${sha.slice(0, 8)}`,
 ) as { statuses: Record<string, unknown>[] }[];
 if (!Array.isArray(pages) || pages.some((p) => !Array.isArray(p.statuses))) {
  throw new GitHubError("invalid commit statuses response");
 }
 return pages.flatMap((p) => p.statuses).map((s) => ({
  id: Number(s.id), context: String(s.context ?? ""), state: String(s.state ?? ""),
 }));
}

export async function postComment(
 repo: string,
 number: number,
 body: string,
 token: string,
): Promise<number> {
 const raw = (await ghApi(
  token,
  [`repos/${repo}/issues/${number}/comments`, "--method", "POST", "-f", `body=${body}`],
  `comment on #${number}`,
 )) as { id?: number } | null;
 return Number(raw?.id ?? 0);
}

export async function listComments(
 repo: string,
 number: number,
 token: string,
): Promise<IssueComment[]> {
 const raw = await ghApi(
  token,
  [`repos/${repo}/issues/${number}/comments?per_page=100`],
  `list comments on #${number}`,
 );
 return (Array.isArray(raw) ? raw : []).map((c) => {
  const r = c as Record<string, unknown>;
  const user = (r.user ?? {}) as Record<string, unknown>;
  return {
   id: Number(r.id),
   author: String(user.login ?? ""),
   body: String(r.body ?? ""),
  };
 });
}

/**
 * A `--paginate --slurp` read: one array per page. Anything else (a page that
 * is not a list) throws, so a caller never decides on part of the answer.
 */
function pagedList(raw: unknown, label: string): Record<string, unknown>[] {
 if (!Array.isArray(raw) || raw.some((page) => !Array.isArray(page))) {
  throw new GitHubError(`${label}: invalid paged response`);
 }
 return (raw as unknown[][]).flat().map((item) => (item ?? {}) as Record<string, unknown>);
}

const pushActivity = z.object({
 ref: z.string(), activity_type: z.string(),
 before: z.string().regex(/^[0-9a-f]{40}$/), after: z.string().regex(/^[0-9a-f]{40}$/),
 actor: z.object({ login: z.string().min(1), type: z.literal("User") }),
});

export function operatorPushHistoryRefusal(range: OperatorPushRange, activities: readonly unknown[]): string | null {
 const ref = `refs/heads/${range.branch}`;
 let next = range.to;
 const visited = new Set([next]);
 for (const [index, raw] of activities.entries()) {
  const activity = pushActivity.safeParse(raw);
  if (!activity.success) return `GitHub activity at ${next} has incomplete push or actor evidence`;
  const { ref: observedRef, activity_type: kind, actor, before, after } = activity.data;
  if (observedRef !== ref || after !== next) return `GitHub activity expected ${ref} at ${next}, found ${observedRef} at ${after}`;
  if (kind !== "push" && kind !== "force_push") return `GitHub reports ${kind} at ${after} instead of a push`;
  if (actor.login.toLowerCase() !== range.operator.toLowerCase()) return `GitHub attributes the push at ${after} to ${actor.login}; expected ${range.operator}`;
  if (visited.has(before) || /^0{40}$/.test(before)) return `GitHub activity is discontinuous or cyclic at ${before}`;
  if (before === range.from) {
   const departure = z.object({ ref: z.literal(ref), before: z.literal(before) });
   const priorDeparture = activities.slice(index + 1).some(item => departure.safeParse(item).success);
   return priorDeparture ? `GitHub shows more than one departure from checkpoint ${before}; its push history is ambiguous` : null;
  }
  visited.add(before);
  next = before;
 }
 return `GitHub activity ended at ${next} before checkpoint ${range.from}`;
}

export async function operatorPushRefusal(range: OperatorPushRange, token: string): Promise<string | null> {
 const ref = encodeURIComponent(`refs/heads/${range.branch}`);
 const label = "read branch push activity";
 try {
  const pages = await ghApi(token, [`repos/${range.repo}/activity?ref=${ref}&direction=desc&per_page=100`, "--paginate", "--slurp"], label);
  return operatorPushHistoryRefusal(range, pagedList(pages, label));
 } catch (error) {
  if (!(error instanceof GitHubError)) throw error;
  return `GitHub could not supply branch activity: ${error.message}`;
 }
}

/** Every comment on an issue (a graph node), every page, oldest first (node #250, D8). */
export async function issueComments(
 repo: string,
 issue: number,
 token: string,
): Promise<IssueComment[]> {
 const label = `comments on #${issue}`;
 const raw = await ghApi(token, [`repos/${repo}/issues/${issue}/comments?per_page=100`, "--paginate", "--slurp"], label);
 return pagedList(raw, label).map((r) => ({
  id: Number(r.id),
  author: String(((r.user ?? {}) as Record<string, unknown>).login ?? ""),
  body: String(r.body ?? ""),
 }));
}

/**
 * Every reaction on an issue comment, every page (node #250, ruling D9): the
 * reacting login and GitHub's content. Any failed page throws.
 */
export async function commentReactions(
 repo: string,
 commentId: string,
 token: string,
): Promise<CommentReaction[]> {
 if (!/^\d+$/.test(commentId)) throw new GitHubError(`reactions: comment id ${JSON.stringify(commentId)} is not numeric`);
 const label = `reactions on comment ${commentId}`;
 const raw = await ghApi(token, [`repos/${repo}/issues/comments/${commentId}/reactions?per_page=100`, "--paginate", "--slurp"], label);
 return pagedList(raw, label).map((r) => ({
  author: String(((r.user ?? {}) as Record<string, unknown>).login ?? ""),
  content: String(r.content ?? ""),
 }));
}

/**
 * Every issue carrying `label`, open or closed, every page (node #251, the
 * intake gate's marker lookup). The list endpoint, not search: a node added a
 * moment ago is listed at once, where the search index lags. Pull requests
 * share the list and are dropped. Any failed page throws.
 */
export async function issuesWithLabel(
 repo: string,
 label: string,
 token: string,
): Promise<LabeledIssue[]> {
 const where = `issues labelled ${label}`;
 const raw = await ghApi(
  token,
  [`repos/${repo}/issues?labels=${encodeURIComponent(label)}&state=all&per_page=100`, "--paginate", "--slurp"],
  where,
 );
 return pagedList(raw, where)
  .filter((r) => r.pull_request === undefined || r.pull_request === null)
  .map((r) => {
   const number = Number(r.number);
   if (!Number.isSafeInteger(number) || number <= 0) throw new GitHubError(`${where}: an issue without a number`);
   return { number, body: String(r.body ?? ""), author: String(((r.user ?? {}) as Record<string, unknown>).login ?? "") };
  });
}

/** Existing GitHub gate semantics: named non-conflict states were allowed. */
export function githubMergeState(mergeable: unknown, state: unknown): MergeState {
 if (state === "behind") return "needs-rebase";
 if (mergeable === false || state === "dirty") return "conflict";
 // New API states must never silently become mergeable, even while computing.
 if (!["clean", "blocked", "unstable", "behind", "draft", "unknown", "has_hooks"].includes(String(state ?? "unknown"))) return "unknown";
 if (typeof mergeable !== "boolean" || state === "unknown" || state == null) return "pending";
 return "mergeable";
}

export async function ciVerdictFor(repo: string, sha: string, token: string, purpose: CiPurpose = "merge", advisoryChecks: readonly string[] = []): Promise<CiVerdict> {
 if (purpose !== "research") return githubCiVerdict(repo, await checkRunsFor(repo, sha, token), { purpose, advisoryChecks });
 const [runs, workflows, statuses] = await Promise.all([
  checkRunsFor(repo, sha, token), workflowRunsFor(repo, sha, token), commitStatusesFor(repo, sha, token),
 ]);
 return githubCiVerdict(repo, runs, { purpose, workflows, statuses });
}

/** How many failed runs a CI fix pass reads, and how much of each log's end. */
const CI_LOG_RUNS = 3;
const CI_LOG_TAIL_CHARS = 6_000;

/**
 * The end of each failed run's log (GitHub Actions: a check run's id is its
 * job id), with the runner's timestamps dropped. A run whose log cannot be
 * read (a third-party check app, an expired log) is named with the reason:
 * the fix pass still gets the job name and the verdict.
 */
export async function ciFailureLog(repo: string, runs: CiFailedRun[], token: string): Promise<string> {
 const parts: string[] = [];
 for (const run of runs.slice(0, CI_LOG_RUNS)) {
  let body: string;
  try {
   const raw = await ghApiText(token, [`repos/${repo}/actions/jobs/${run.id}/logs`], `log of job ${run.id}`);
   const text = raw.split("\n").map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "")).join("\n");
   body = text.length > CI_LOG_TAIL_CHARS ? `[…]\n${text.slice(-CI_LOG_TAIL_CHARS)}` : text;
  } catch (error) {
   body = `(log not readable: ${error instanceof Error ? error.message.slice(0, 200) : String(error)})`;
  }
  parts.push(`### ${run.name} (${run.conclusion})\n${body}`);
 }
 if (runs.length > CI_LOG_RUNS) parts.push(`(${runs.length - CI_LOG_RUNS} more failed run(s): ${runs.slice(CI_LOG_RUNS).map((r) => r.name).join(", ")})`);
 return parts.join("\n\n");
}

/** One `gh api` request returning parsed JSON; injectable so App token and check-run calls run offline. */
export type GhApi = (token: string, args: string[], label: string) => Promise<unknown>;

const base64url = (input: string | Buffer): string => Buffer.from(input).toString("base64url");

/** A short-lived RS256 JWT identifying the GitHub App; the only use of its private key. */
export function mintAppJwt(appId: number, privateKeyPem: string, nowSeconds: number = Math.floor(Date.now() / 1000)): string {
 const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
 const payload = base64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: appId }));
 const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(privateKeyPem);
 return `${header}.${payload}.${base64url(signature)}`;
}

export interface InstallationToken {
 token: string;
 expiresAtMs: number;
}

/** The in-process HTTP call the App JWT exchange uses; injectable so tests never reach GitHub. */
export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

interface InstallationTokenScope {
 repositories: readonly string[];
 permissions: Readonly<Record<string, "read">>;
}

export interface AppRequestOptions {
 apiBaseUrl?: string;
 fetch?: FetchFn;
 timeoutMs?: number;
}

const APP_REQUEST_TIMEOUT_MS = 30_000;

async function appBearerJson(jwt: string, path: string, label: string, options: AppRequestOptions, request: { method: "GET" | "POST"; body?: string }): Promise<Record<string, unknown> | null> {
 const apiBaseUrl = GitHubApiBaseUrlSchema.parse(options.apiBaseUrl);
 const fetchFn = options.fetch ?? fetch;
 const timeoutMs = options.timeoutMs ?? APP_REQUEST_TIMEOUT_MS;
 const redact = (text: string): string => (jwt.length > 0 ? text.replaceAll(jwt, "[jwt]") : text).slice(0, 200);
 const timedOut = (error: unknown): boolean => error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
 const timeout = new GitHubError(`${label}: timed out after ${timeoutMs}ms`);
 const headers: Record<string, string> = {
  Authorization: `Bearer ${jwt}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  ...(request.body === undefined ? {} : { "Content-Type": "application/json" }),
 };
 let response: Response;
 try {
  response = await fetchFn(`${apiBaseUrl}${path}`, {
   method: request.method,
   headers,
   ...(request.body === undefined ? {} : { body: request.body }),
   redirect: "error",
   signal: AbortSignal.timeout(timeoutMs),
  });
 } catch (error) {
  throw timedOut(error) ? timeout : new GitHubError(`${label}: request failed: ${redact(error instanceof Error ? error.message : String(error))}`);
 }
 const raw = (await response.json().catch((error: unknown) => { if (timedOut(error)) throw timeout; return null; })) as Record<string, unknown> | null;
 if (!response.ok) {
  const message = typeof raw?.message === "string" ? `: ${redact(raw.message)}` : "";
  throw new GitHubError(`${label}: HTTP ${response.status}${message}`);
 }
 return raw;
}

/**
 * Exchange the App JWT for one installation's token, in-process under `Authorization: Bearer`:
 * `gh` would send the JWT under the `token` scheme, which GitHub refuses, and would put it in a
 * child's environment. Any refusal or malformed answer throws without either credential.
 */
export async function createInstallationToken(jwt: string, installationId: number, options: AppRequestOptions & { scope?: InstallationTokenScope } = {}): Promise<InstallationToken> {
 const raw = await appBearerJson(jwt, `/app/installations/${installationId}/access_tokens`, `installation ${installationId} token`, options, {
  method: "POST",
  ...(options.scope === undefined ? {} : { body: JSON.stringify(options.scope) }),
 });
 const expiresAtMs = typeof raw?.expires_at === "string" ? Date.parse(raw.expires_at) : Number.NaN;
 if (typeof raw?.token !== "string" || raw.token.length === 0 || !Number.isFinite(expiresAtMs)) {
  throw new GitHubError(`installation ${installationId} token: invalid response`);
 }
 return { token: raw.token, expiresAtMs };
}

/** The App's own view of one installation: the account it sits on, its app, and how far it reaches. */
export interface AppInstallation {
 account: string;
 appId: number;
 writePermissions: string[];
}

/**
 * Read one installation under the App JWT (`GET /app/installations/{id}`), so a caller can
 * bind a configured installation id to the account and the read-only reach it expects before
 * it mints a token from it.
 */
export async function readAppInstallation(jwt: string, installationId: number, options: AppRequestOptions = {}): Promise<AppInstallation> {
 const label = `installation ${installationId}`;
 const raw = await appBearerJson(jwt, `/app/installations/${installationId}`, label, options, { method: "GET" });
 const account = (raw?.account as Record<string, unknown> | null | undefined)?.login;
 const permissions = raw?.permissions;
 if (typeof account !== "string" || account.length === 0 || typeof raw?.app_id !== "number" || typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) {
  throw new GitHubError(`${label}: invalid response`);
 }
 const writePermissions = Object.entries(permissions as Record<string, unknown>)
  .filter(([, level]) => level !== "read")
  .map(([name]) => name);
 return { account, appId: raw.app_id, writePermissions };
}

export type CheckConclusion = "success" | "failure" | "neutral" | "cancelled" | "timed_out";

export interface CheckRunWrite {
 name: string;
 headSha: string;
 conclusion: CheckConclusion;
 title: string;
 summary: string;
 externalId: string;
 startedAtMs?: number;
 completedAtMs: number;
}

/** The checks-only surface of the dedicated App, keyed by repository, commit and check name. */
export interface AppChecks {
 findCheckRun(repo: string, headSha: string, name: string): Promise<number | null>;
 createCheckRun(repo: string, write: CheckRunWrite): Promise<number>;
 updateCheckRun(repo: string, id: number, write: CheckRunWrite): Promise<void>;
}

export interface AppChecksOptions {
 appId: number;
 apiBaseUrl?: string;
 privateKeyPem: string;
 installations: Readonly<Record<string, number>>;
 api?: GhApi;
 fetch?: FetchFn;
 now?: () => number;
}

const TOKEN_REFRESH_MARGIN_MS = 60_000;

function checkRunFields(write: CheckRunWrite, withHead: boolean): string[] {
 const fields = [
  ...(withHead ? ["-f", `head_sha=${write.headSha}`, "-f", `name=${write.name}`] : []),
  "-f", "status=completed",
  "-f", `conclusion=${write.conclusion}`,
  "-f", `external_id=${write.externalId}`,
  "-f", `completed_at=${new Date(write.completedAtMs).toISOString()}`,
  "-f", `output[title]=${write.title}`,
  "-f", `output[summary]=${write.summary}`,
 ];
 if (write.startedAtMs !== undefined) fields.push("-f", `started_at=${new Date(write.startedAtMs).toISOString()}`);
 return fields;
}

function apiAtBase(apiBaseUrl: string, request: GhApi = ghApi): GhApi {
 const host = new URL(apiBaseUrl).host;
 return (token, [path, ...args], label) => request(token, [`${apiBaseUrl}/${path}`, ...args, "--hostname", host], label);
}

/**
 * Check-run writes as the App's installation on the repository's owner. A token
 * is minted lazily and cached until shortly before it expires; a missing
 * installation or a refused token request throws before any write.
 */
export function appChecksClient(options: AppChecksOptions): AppChecks {
 const apiBaseUrl = GitHubApiBaseUrlSchema.parse(options.apiBaseUrl);
 const api = apiAtBase(apiBaseUrl, options.api ?? ((token, args, label) => ghApi(token, args, label, APP_INSTALLATION_SOURCE)));
 const now = options.now ?? Date.now;
 const installations = new Map(Object.entries(options.installations).map(([owner, id]) => [owner.toLowerCase(), id]));
 const tokens = new Map<number, InstallationToken>();

 async function tokenFor(repo: string): Promise<string> {
  const owner = (repo.split("/")[0] ?? "").toLowerCase();
  const installationId = installations.get(owner);
  if (installationId === undefined) throw new GitHubError(`no GitHub App installation configured for ${owner}`);
  const cached = tokens.get(installationId);
  if (cached !== undefined && cached.expiresAtMs - now() > TOKEN_REFRESH_MARGIN_MS) return cached.token;
  const minted = await createInstallationToken(mintAppJwt(options.appId, options.privateKeyPem, Math.floor(now() / 1000)), installationId, { apiBaseUrl, fetch: options.fetch });
  tokens.set(installationId, minted);
  return minted.token;
 }

 return {
  async findCheckRun(repo, headSha, name) {
   const label = `check runs ${name} on ${headSha}`;
   const raw = await api(
    await tokenFor(repo),
    [`repos/${repo}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(name)}&app_id=${options.appId}&per_page=100`, "--paginate", "--slurp"],
    label,
   );
   if (!Array.isArray(raw)) throw new GitHubError(`${label}: invalid paged response`);
   const ids = (raw as Record<string, unknown>[])
    .flatMap((page) => (Array.isArray(page.check_runs) ? (page.check_runs as Record<string, unknown>[]) : []))
    .filter((run) => run.name === name && ((run.app ?? {}) as Record<string, unknown>).id === options.appId)
    .map((run) => Number(run.id));
   if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new GitHubError(`${label}: a check run without an id`);
   return ids.length === 0 ? null : Math.max(...ids);
  },
  async createCheckRun(repo, write) {
   const label = `create check run ${write.name} on ${write.headSha}`;
   const raw = (await api(await tokenFor(repo), [`repos/${repo}/check-runs`, "--method", "POST", ...checkRunFields(write, true)], label)) as Record<string, unknown> | null;
   const id = Number(raw?.id);
   if (!Number.isSafeInteger(id) || id <= 0) throw new GitHubError(`${label}: response without an id`);
   return id;
  },
  async updateCheckRun(repo, id, write) {
   await api(await tokenFor(repo), [`repos/${repo}/check-runs/${id}`, "--method", "PATCH", ...checkRunFields(write, false)], `update check run ${id}`);
  },
 };
}

/** Head SHAs of the open pull requests that contain `sha` (the machine account's read, not the App's). */
export async function openPullHeadsContaining(repo: string, sha: string, token: string, options: { apiBaseUrl?: string; api?: GhApi } = {}): Promise<string[]> {
 const api = apiAtBase(GitHubApiBaseUrlSchema.parse(options.apiBaseUrl), options.api);
 const label = `pull requests containing ${sha}`;
 const raw = await api(token, [`repos/${repo}/commits/${sha}/pulls?per_page=100`, "--paginate", "--slurp"], label);
 return pagedList(raw, label)
  .filter((pr) => pr.state === "open")
  .map((pr) => ((pr.head ?? {}) as Record<string, unknown>).sha)
  .filter((head): head is string => typeof head === "string" && head.length > 0);
}

export interface PullRequestHead {
 number: number;
 state: "open" | "closed" | "merged";
 headRepository: string | null;
 baseRepository: string | null;
 headSha: string;
}

export async function listPullRequestHeads(repo: string, token: string, api: GhApi = ghApi): Promise<PullRequestHead[]> {
 const label = `open pull requests in ${repo}`;
 const raw = await api(token, [`repos/${repo}/pulls?state=open&per_page=100`, "--paginate", "--slurp"], label);
 const repository = (value: unknown): string | null => {
  if (value === null || typeof value !== "object") return null;
  const name: unknown = (value as Record<string, unknown>).full_name;
  return typeof name === "string" ? name : null;
 };
 return pagedList(raw, label).map(pr => {
  const head = (pr.head ?? {}) as Record<string, unknown>, base = (pr.base ?? {}) as Record<string, unknown>;
  return {
   number: Number(pr.number),
   state: pr.merged === true || typeof pr.merged_at === "string" ? "merged" : pr.state === "open" ? "open" : "closed",
   headRepository: repository(head.repo), baseRepository: repository(base.repo),
   headSha: typeof head.sha === "string" ? head.sha : "",
  };
 });
}

/** The newest release's tag on `repo`, or null when it has none. */
export async function latestReleaseTag(repo: string, token: string, source = WRITE_TOKEN_SOURCE): Promise<string | null> {
 const raw = await ghApi(token, [`repos/${repo}/releases?per_page=1`], `latest release of ${repo}`, source);
 const tag = (Array.isArray(raw) ? raw[0] as { tag_name?: unknown } | undefined : undefined)?.tag_name;
 return typeof tag === "string" && tag.length > 0 ? tag : null;
}

/** `branch`'s head on `repo` and how many commits it has that `tag` lacks; every commit counts when there is no tag. */
export async function commitsSinceTag(repo: string, tag: string | null, branch: string, token: string, source = WRITE_TOKEN_SOURCE): Promise<{ head: string; ahead: number }> {
 const commit = await ghApi(token, [`repos/${repo}/commits/${encodeURIComponent(branch)}`], `head of ${repo} ${branch}`, source) as { sha?: unknown } | null;
 const head = commit?.sha;
 if (typeof head !== "string" || !/^[0-9a-f]{40}$/.test(head)) throw new GitHubError(`head of ${repo} ${branch}: no commit SHA`);
 if (tag === null) return { head, ahead: 1 };
 const comparison = await ghApi(token, [`repos/${repo}/compare/${encodeURIComponent(tag)}...${head}`], `compare ${repo} ${tag}...${branch}`, source) as { ahead_by?: unknown } | null;
 const ahead = comparison?.ahead_by;
 if (typeof ahead !== "number") throw new GitHubError(`compare ${repo} ${tag}...${branch}: no ahead_by`);
 return { head, ahead };
}

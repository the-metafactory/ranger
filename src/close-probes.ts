import { parseForgeRef, qualifiedRepo, repoIdentity } from "./forge-ref.ts";
import { GitSafetyError, fetchRemoteBranch, safeGit, type GitCredential } from "./git-ops.ts";

export type ProbeRecord = Record<string, unknown> & { type: string };

const SHA = /^[0-9a-f]{7,40}$/i;

function text(probe: ProbeRecord, key: string): string | undefined {
 const value = probe[key];
 return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function branchRefName(ref: string | undefined): string | null {
 if (ref === undefined) return null;
 const value = ref.trim();
 if (value.length === 0 || SHA.test(value)) return null;
 if (value.startsWith("refs/heads/")) return value.slice("refs/heads/".length);
 if (value.startsWith("refs/remotes/origin/")) return value.slice("refs/remotes/origin/".length);
 if (value.startsWith("refs/")) return null;
 if (value.startsWith("origin/")) return value.slice("origin/".length);
 return value;
}

export function closeProbeRefs(probes: readonly ProbeRecord[] | undefined, repo: string): string[] {
 const own = parseForgeRef(repo);
 const identities = new Set([repo, repoIdentity(own), qualifiedRepo(own)]);
 const refs: string[] = [];
 for (const probe of probes ?? []) {
  const probeRepo = text(probe, "repo");
  if (probeRepo !== undefined && !identities.has(probeRepo)) continue;
  const named = probe.type === "artifact-exists"
   ? [text(probe, "atRef")]
   : probe.type === "git-ref-exists"
    ? [text(probe, "ref")]
    : probe.type === "git-merged-into"
     ? [text(probe, "ref"), text(probe, "into")]
     : [];
  for (const ref of named) {
   const branch = branchRefName(ref);
   if (branch !== null && !refs.includes(branch)) refs.push(branch);
  }
 }
 return refs;
}

export function researchCloseProbeRefusal(
 kind: string | undefined,
 probes: readonly ProbeRecord[] | undefined,
 base: string,
): string | null {
 if (kind !== "research") return null;
 const baseRefs = new Set([base, "main", `origin/${base}`, "origin/main", `refs/heads/${base}`, "refs/heads/main"]);
 for (const probe of probes ?? []) {
  if (probe.type !== "artifact-exists") continue;
  const atRef = text(probe, "atRef");
  if (atRef === undefined || !baseRefs.has(atRef)) continue;
  const path = text(probe, "path") ?? "(unnamed)";
  return `research close probe artifact-exists ${path} at ${atRef} can never pass: the research lane writes findings.md to a draft branch that stays unmerged, so no file lands on ${atRef}`;
 }
 return null;
}

async function checkedOutWorktree(canonical: string, branch: string): Promise<string | null> {
 const result = await safeGit(["worktree", "list", "--porcelain"], { cwd: canonical, timeoutMs: 10_000 });
 if (result.code !== 0) {
  throw new GitSafetyError(`cannot list worktrees in ${canonical}: ${result.stderr.trim()}`);
 }
 let current: string | null = null;
 for (const line of result.stdout.split("\n")) {
  if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
  else if (line === `branch refs/heads/${branch}`) return current;
 }
 return null;
}

async function fastForwardLocal(canonical: string, branch: string, remote: string): Promise<void> {
 const worktree = await checkedOutWorktree(canonical, branch);
 const args = worktree === null
  ? ["fetch", ".", `${remote}:refs/heads/${branch}`]
  : ["merge", "--ff-only", remote];
 const result = await safeGit(args, { cwd: worktree ?? canonical, timeoutMs: 120_000 });
 if (result.code !== 0) {
  throw new GitSafetyError(`cannot refresh close probe ref ${branch} from ${remote}: ${result.stderr.trim()}`);
 }
}

export async function refreshCloseProbeRefs(
 canonical: string,
 probes: readonly ProbeRecord[] | undefined,
 repo: string,
 credential: GitCredential,
): Promise<void> {
 for (const branch of closeProbeRefs(probes, repo)) {
  const remote = await fetchRemoteBranch(canonical, branch, credential);
  if (remote === null) continue;
  await fastForwardLocal(canonical, branch, remote);
 }
}

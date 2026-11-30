import { parseForgeRef, qualifiedRepo, repoIdentity } from "./forge-ref.ts";
import { fetchRemoteBranch, fastForwardBranch, forgetBranch, type GitCredential } from "./git-ops.ts";

export type ProbeRecord = Record<string, unknown> & { type: string };

const SHA = /^[0-9a-f]{7,40}$/i;
const REF_PREFIXES = ["refs/heads/", "refs/remotes/origin/", "origin/"];
const REF_FORBIDDEN = new Set([" ", "\t", "~", "^", ":", "?", "*", "[", "\\"]);
const REF_KEYS = new Map<string, readonly string[]>([
 ["artifact-exists", ["atRef"]],
 ["git-ref-exists", ["ref"]],
 ["git-merged-into", ["ref", "into"]],
]);
const PRESENCE_KEYS = new Map<string, readonly string[]>([
 ["artifact-exists", ["atRef"]],
 ["git-ref-exists", ["ref"]],
]);

function text(probe: ProbeRecord, key: string): string | undefined {
 const value = probe[key];
 return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isBranchName(name: string): boolean {
 if (name.length === 0 || name.startsWith("-") || name.endsWith("/") || name.endsWith(".")) return false;
 if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
 for (const part of name.split("/")) {
  if (part.length === 0 || part.startsWith(".") || part.endsWith(".lock")) return false;
 }
 for (const char of name) {
  const code = char.codePointAt(0) ?? 0;
  if (code < 0x20 || code === 0x7f || REF_FORBIDDEN.has(char)) return false;
 }
 return true;
}

function stripRefPrefix(value: string): string | null {
 for (const prefix of REF_PREFIXES) {
  if (value.startsWith(prefix)) return value.slice(prefix.length);
 }
 return value.startsWith("refs/") ? null : value;
}

export function branchRefName(ref: string | undefined): string | null {
 const value = ref?.trim() ?? "";
 if (value.length === 0 || SHA.test(value)) return null;
 const name = stripRefPrefix(value);
 return name !== null && isBranchName(name) ? name : null;
}

function baseRefName(ref: string | undefined, base: string): string | null {
 const branch = branchRefName(ref);
 return branch !== null && (branch === base || branch === "main") ? branch : null;
}

function probeRefs(
 probes: readonly ProbeRecord[] | undefined,
 repo: string,
 keys: ReadonlyMap<string, readonly string[]>,
): string[] {
 const own = parseForgeRef(repo);
 const identities = new Set([repo, repoIdentity(own), qualifiedRepo(own)]);
 const refs: string[] = [];
 for (const probe of probes ?? []) {
  const probeRepo = text(probe, "repo");
  if (probeRepo !== undefined && !identities.has(probeRepo)) continue;
  for (const key of keys.get(probe.type) ?? []) {
   const branch = branchRefName(text(probe, key));
   if (branch !== null && !refs.includes(branch)) refs.push(branch);
  }
 }
 return refs;
}

export function closeProbeRefs(probes: readonly ProbeRecord[] | undefined, repo: string): string[] {
 return probeRefs(probes, repo, REF_KEYS);
}

export function researchCloseProbeRefusal(
 kind: string | undefined,
 probes: readonly ProbeRecord[] | undefined,
 base: string,
): string | null {
 if (kind !== "research") return null;
 for (const probe of probes ?? []) {
  const atBase = probe.type === "artifact-exists" ? baseRefName(text(probe, "atRef"), base) : null;
  if (atBase !== null) {
   const path = text(probe, "path") ?? "(unnamed)";
   return `research close probe artifact-exists ${path} at ${atBase} can never pass: the research lane writes findings.md to a draft branch that stays unmerged, so no file lands on ${atBase}`;
  }
  const intoBase = probe.type === "git-merged-into" ? baseRefName(text(probe, "into"), base) : null;
  if (intoBase !== null) {
   const ref = text(probe, "ref") ?? "(unnamed)";
   return `research close probe git-merged-into ${ref} into ${intoBase} can never pass: the research lane writes findings.md to a draft branch that stays unmerged, so ${ref} is never merged into ${intoBase}`;
  }
 }
 return null;
}

export async function refreshCloseProbeRefs(
 canonical: string,
 probes: readonly ProbeRecord[] | undefined,
 repo: string,
 credential: GitCredential,
 opts: { skip?: readonly string[] } = {},
): Promise<void> {
 const skip = new Set(opts.skip ?? []);
 const mustExist = new Set(probeRefs(probes, repo, PRESENCE_KEYS));
 for (const branch of closeProbeRefs(probes, repo)) {
  if (skip.has(branch)) continue;
  const remote = await fetchRemoteBranch(canonical, branch, credential);
  if (remote !== null) {
   await fastForwardBranch(canonical, branch, remote);
   continue;
  }
  if (mustExist.has(branch)) await forgetBranch(canonical, branch);
 }
}

import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeGit } from "../git-ops.ts";
import type { RunOptions, RunResult } from "../exec.ts";

const SHA = /^[0-9a-f]{40}$/;
const HEADER_LIMIT_BYTES = 1024 * 1024;
const FIELD = "\u001f";
const GIT_TIMEOUT_MS = 120_000;

export interface CommitIdentity { name: string; email: string }

export class ReturnBundleRefusal extends Error {
 constructor(readonly code: "header" | "prerequisite" | "verify" | "fetch" | "base" | "author" | "apply", message: string) {
  super(message);
 }
}

export interface ContainerWorkerTransport {
 run(input: { prompt: string; sourceBundle: string; returnBundle: string; opts: RunOptions }): Promise<RunResult>;
}

export interface ContainerWorkerPass {
 worktree: string;
 base: string;
 recordedBase: string;
 fetchedBaseTip: string | null;
 author: CommitIdentity;
 transport: ContainerWorkerTransport;
}

async function git(worktree: string, args: string[]): Promise<RunResult> {
 return safeGit(["--no-replace-objects", ...args], { cwd: worktree, timeoutMs: GIT_TIMEOUT_MS });
}

async function revParse(worktree: string, rev: string): Promise<string | null> {
 const r = await git(worktree, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
 const sha = r.stdout.trim();
 return r.code === 0 && SHA.test(sha) ? sha : null;
}

async function isAncestor(worktree: string, ancestor: string, descendant: string): Promise<boolean> {
 return (await git(worktree, ["merge-base", "--is-ancestor", ancestor, descendant])).code === 0;
}

export async function createSourceBundle(input: { worktree: string; base: string; fetchedBaseTip: string | null; outPath: string }): Promise<void> {
 const baseRef = `refs/remotes/origin/${input.base}`;
 const refs = ["HEAD"];
 if (input.fetchedBaseTip !== null) {
  if (await revParse(input.worktree, baseRef) !== input.fetchedBaseTip) throw Error(`${baseRef} is not the supervisor-fetched base tip`);
  refs.push(baseRef);
 }
 const made = await git(input.worktree, ["bundle", "create", input.outPath, ...refs]);
 if (made.code !== 0) throw Error(`source bundle failed: ${made.stderr.trim().slice(0, 300)}`);
}

export async function bundlePrerequisites(bundlePath: string): Promise<string[]> {
 const file = await open(bundlePath, "r");
 let text: string;
 try {
  const buffer = Buffer.alloc(HEADER_LIMIT_BYTES);
  const { bytesRead } = await file.read(buffer, 0, HEADER_LIMIT_BYTES, 0);
  text = buffer.subarray(0, bytesRead).toString("latin1");
 } finally {
  await file.close();
 }
 const end = text.indexOf("\n\n");
 if (end < 0) throw new ReturnBundleRefusal("header", "return bundle header is unterminated or too large");
 const [signature, ...lines] = text.slice(0, end).split("\n");
 if (signature !== "# v2 git bundle" && signature !== "# v3 git bundle") throw new ReturnBundleRefusal("header", "return bundle is not a git bundle");
 const prerequisites: string[] = [];
 for (const line of lines) {
  if (!line.startsWith("-")) continue;
  const sha = line.slice(1, 41);
  if (!SHA.test(sha)) throw new ReturnBundleRefusal("header", "return bundle names a malformed prerequisite");
  prerequisites.push(sha);
 }
 return prerequisites;
}

export interface VerifyReturnBundle {
 worktree: string;
 bundlePath: string;
 recordedBase: string;
 fetchedBaseTip: string | null;
 author: CommitIdentity;
}

export async function verifyReturnBundle(input: VerifyReturnBundle): Promise<{ tip: string }> {
 const { worktree, bundlePath, recordedBase, fetchedBaseTip, author } = input;
 const known = [recordedBase, ...(fetchedBaseTip === null ? [] : [fetchedBaseTip])];
 const prerequisites = await bundlePrerequisites(bundlePath);
 if (prerequisites.length === 0) throw new ReturnBundleRefusal("prerequisite", "return bundle declares no prerequisite: it is not a range above the recorded base");
 for (const prerequisite of prerequisites) {
  let allowed = known.includes(prerequisite);
  for (const tip of known) allowed = allowed || await isAncestor(worktree, prerequisite, tip);
  if (!allowed) throw new ReturnBundleRefusal("prerequisite", `return bundle prerequisite ${prerequisite.slice(0, 12)} is neither the recorded base, the fetched base tip nor an ancestor of one`);
 }
 const verified = await git(worktree, ["bundle", "verify", bundlePath]);
 if (verified.code !== 0) throw new ReturnBundleRefusal("verify", `git bundle verify failed: ${verified.stderr.trim().slice(0, 300)}`);

 const quarantine = `refs/ranger/quarantine/${randomUUID()}`;
 try {
  const fetched = await git(worktree, [
   "-c", "core.hooksPath=/dev/null",
   "-c", "transfer.fsckObjects=true",
   "-c", "fetch.fsckObjects=true",
   "-c", "fetch.recurseSubmodules=false",
   "fetch", "--no-tags", "--no-write-fetch-head", bundlePath, `+HEAD:${quarantine}`,
  ]);
  if (fetched.code !== 0) throw new ReturnBundleRefusal("fetch", `return bundle fetch failed: ${fetched.stderr.trim().slice(0, 300)}`);
  const tip = await revParse(worktree, quarantine);
  if (tip === null) throw new ReturnBundleRefusal("fetch", "return bundle fetched no commit");
  if (!await isAncestor(worktree, recordedBase, tip)) throw new ReturnBundleRefusal("base", "return bundle does not descend from the recorded base");
  const range = await git(worktree, ["log", `--format=%H${FIELD}%an${FIELD}%ae${FIELD}%cn${FIELD}%ce`, tip, ...known.map(sha => `^${sha}`)]);
  if (range.code !== 0) throw new ReturnBundleRefusal("author", "return bundle commit range could not be read");
  for (const line of range.stdout.split("\n").filter(Boolean)) {
   const [sha = "", an, ae, cn, ce] = line.split(FIELD);
   if (an !== author.name || ae !== author.email || cn !== author.name || ce !== author.email) {
    throw new ReturnBundleRefusal("author", `commit ${sha.slice(0, 12)} is not authored and committed by the machine identity`);
   }
  }
  return { tip };
 } finally {
  await git(worktree, ["update-ref", "-d", quarantine]);
 }
}

export function containerWorkerRun(pass: ContainerWorkerPass): (prompt: string, opts: RunOptions) => Promise<RunResult> {
 return async (prompt, opts) => {
  const scratch = await mkdtemp(join(tmpdir(), "ranger-worker-bundle-"));
  try {
   const sourceBundle = join(scratch, "source.bundle");
   const returnBundle = join(scratch, "out.bundle");
   await createSourceBundle({ worktree: pass.worktree, base: pass.base, fetchedBaseTip: pass.fetchedBaseTip, outPath: sourceBundle });
   const result = await pass.transport.run({ prompt, sourceBundle, returnBundle, opts });
   if (result.code !== 0 || !await stat(returnBundle).then(s => s.isFile(), () => false)) return result;
   const refused = (error: unknown): RunResult => ({ ...result, code: 1, stderr: `${result.stderr}\nreturn bundle refused: ${error instanceof Error ? error.message : "unknown"}`.trim() });
   try {
    const head = await revParse(pass.worktree, "HEAD");
    if (head !== pass.recordedBase) throw new ReturnBundleRefusal("apply", "worktree HEAD moved while the container worker ran");
    const { tip } = await verifyReturnBundle({ worktree: pass.worktree, bundlePath: returnBundle, recordedBase: pass.recordedBase, fetchedBaseTip: pass.fetchedBaseTip, author: pass.author });
    const merged = await git(pass.worktree, ["merge", "--ff-only", tip]);
    if (merged.code !== 0) throw new ReturnBundleRefusal("apply", `fast-forward to the verified tip failed: ${merged.stderr.trim().slice(0, 300)}`);
    return result;
   } catch (error) {
    return refused(error);
   }
  } finally {
   await rm(scratch, { recursive: true, force: true });
  }
 };
}

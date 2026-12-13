import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isGitReference } from "../git-ops.ts";
import { observePlacement } from "./placement-evidence.ts";
import { workerGit as git, WorkerDeadline } from "./worker-git.ts";
import type { WorkerRefusal } from "./worker-request.ts";
import type { EgressAccounting } from "./worker-contract.ts";
import type { WorkerPassMeasurements } from "./worker-pass-receipt.ts";
import type { RunOptions, RunResult } from "../exec.ts";

const SHA = /^[0-9a-f]{40}$/;
const HEADER_LIMIT_BYTES = 1024 * 1024;
const FIELD = "\u001f";
const CACHED_SOURCE_BUNDLES = 4;

export interface CommitIdentity { name: string; email: string }

export class ReturnBundleRefusal extends Error {
 constructor(readonly code: "header" | "prerequisite" | "verify" | "fetch" | "base" | "author" | "apply", message: string) {
  super(message);
 }
}

class InvalidWorkerReturn extends ReturnBundleRefusal {}

export interface ContainerWorkerTransportResult extends RunResult {
 deadlineMs?: number;
 recordAdoption?: (tip: string) => Promise<void>;
 recordRejection?: (digest: string) => Promise<void>;
 workerHead?: string;
 cleanupFailed?: boolean;
 cleanupConfirmed?: true;
 refusal?: WorkerRefusal;
 notLaunched?: boolean;
 egress?: EgressAccounting;
 measurements?: WorkerPassMeasurements;
}

export interface ContainerWorkerTransport {
 readonly timeoutMs?: number;
 run(input: { startedAtMs?: number; deadlineMs?: number; prompt: string; sourceBundle: string; returnBundle: string; base: string; recordedBase: string; fetchedBaseTip: string | null; author: CommitIdentity; opts: RunOptions }): Promise<ContainerWorkerTransportResult>;
}

export interface ContainerWorkerPass {
 guard?: {
  lane?: "research" | "implement";
  fence: (action: string) => void;
  adopt: (apply: (fd?: number) => Promise<void>) => Promise<void>;
 };
 worktree: string;
 base: string;
 recordedBase: string;
 fetchedBaseTip: string | null;
 author: CommitIdentity;
 transport: ContainerWorkerTransport;
 cacheDir?: string;
}

async function revParse(worktree: string, rev: string, deadline?: number): Promise<string | null> {
 const r = await git(worktree, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], deadline);
 const sha = r.stdout.trim();
 return r.code === 0 && SHA.test(sha) ? sha : null;
}

async function isAncestor(worktree: string, ancestor: string, descendant: string, check: "prerequisite" | "base", deadline?: number) {
 const result = await git(worktree, ["merge-base", "--is-ancestor", ancestor, descendant], deadline);
 if (result.code !== 0 && result.code !== 1) throw new ReturnBundleRefusal(check, "return bundle ancestry could not be checked");
 return result.code === 0;
}

export async function hasReturnBundle(path: string): Promise<boolean> {
 try {
  if (!(await lstat(path)).isFile()) throw new ReturnBundleRefusal("apply", "return bundle is not a regular file");
  return true;
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
  throw error;
 }
}

async function sha256File(path: string): Promise<string> {
 const hash = createHash("sha256");
 for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
 return hash.digest("hex");
}

async function copyWithDigest(source: string, target: string): Promise<string> {
 const hash = createHash("sha256");
 const file = await open(target, "w", 0o600);
 try {
  for await (const chunk of createReadStream(source)) {
   hash.update(chunk as Buffer);
   await file.write(chunk as Buffer);
  }
 } finally {
  await file.close();
 }
 return hash.digest("hex");
}

async function cachedBundles(input: { cacheDir: string; key: string }): Promise<{ path: string; digest: string }[]> {
 const prefix = `source-${input.key}-`;
 const suffix = ".bundle";
 return (await readdir(input.cacheDir, { withFileTypes: true }))
  .filter(entry => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(suffix))
  .map(entry => ({ path: join(input.cacheDir, entry.name), digest: entry.name.slice(prefix.length, -suffix.length) }));
}

async function pruneCache(dir: string): Promise<void> {
 const entries = await readdir(dir, { withFileTypes: true });
 const bundles = entries.filter(entry => entry.isFile() && entry.name.startsWith("source-") && entry.name.endsWith(".bundle"));
 const dated = await Promise.all(bundles.map(async entry => ({ name: entry.name, mtime: (await stat(join(dir, entry.name))).mtimeMs })));
 dated.sort((left, right) => right.mtime - left.mtime);
 for (const stale of dated.slice(CACHED_SOURCE_BUNDLES)) await unlink(join(dir, stale.name));
}

export async function createSourceBundle(input: { deadline?: number; worktree: string; base: string; fetchedBaseTip: string | null; outPath: string; cacheDir?: string }): Promise<void> {
 const baseRef = `refs/remotes/origin/${input.base}`;
 const refs = ["HEAD"];
 if (input.fetchedBaseTip !== null) {
  if (await revParse(input.worktree, baseRef, input.deadline) !== input.fetchedBaseTip) throw Error(`${baseRef} is not the supervisor-fetched base tip`);
  refs.push(baseRef);
 }
 const build = async (outPath: string): Promise<void> => {
  const made = await git(input.worktree, ["bundle", "create", outPath, ...refs], input.deadline);
  if (made.code !== 0) throw Error(`source bundle failed: ${made.stderr.trim().slice(0, 300)}`);
 };
 if (input.cacheDir === undefined) {
  await build(input.outPath);
  return;
 }
 await mkdir(input.cacheDir, { recursive: true, mode: 0o700 });
 const head = await revParse(input.worktree, "HEAD", input.deadline);
 if (head === null) throw Error("worktree HEAD is not a commit");
 const key = createHash("sha256").update(JSON.stringify([head, input.fetchedBaseTip, input.base])).digest("hex");
 for (const cached of await cachedBundles({ cacheDir: input.cacheDir, key })) {
  if (await copyWithDigest(cached.path, input.outPath) !== cached.digest) continue;
  if ((await git(input.worktree, ["bundle", "verify", input.outPath], input.deadline)).code !== 0) continue;
  return;
 }
 const temporary = join(input.cacheDir, `source-pending-${randomUUID()}.bundle`);
 try {
  await build(temporary);
  if ((await git(input.worktree, ["bundle", "verify", temporary], input.deadline)).code !== 0) throw Error("source bundle does not verify");
  if (await revParse(input.worktree, "HEAD", input.deadline) !== head) throw Error("worktree HEAD moved while the source bundle was built");
  const packed = join(input.cacheDir, `source-${key}-${await sha256File(temporary)}.bundle`);
  await rename(temporary, packed);
  await copyFile(packed, input.outPath);
 }
 finally {
  await rm(temporary, { force: true });
 }
 await pruneCache(input.cacheDir);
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
 if (end < 0) throw new InvalidWorkerReturn("header", "return bundle header is unterminated or too large");
 const [signature, ...lines] = text.slice(0, end).split("\n");
 if (signature !== "# v2 git bundle" && signature !== "# v3 git bundle") throw new InvalidWorkerReturn("header", "return bundle is not a git bundle");
 const prerequisites: string[] = [];
 const references = new Set<string>();
 for (const [index, line] of lines.entries()) {
  if (line.startsWith("@")) {
   if (signature !== "# v3 git bundle" || index !== 0 || line !== "@object-format=sha1") {
    throw new InvalidWorkerReturn("header", "return bundle declares an unsupported capability");
   }
   continue;
  }
  if (line.startsWith("-")) {
   const sha = line.slice(1, 41);
   if (references.size || !SHA.test(sha) || (line.length > 41 && line[41] !== " ")) throw new InvalidWorkerReturn("header", "return bundle names a malformed prerequisite");
   prerequisites.push(sha);
   continue;
  }
  const ref = line.slice(41);
  if (!SHA.test(line.slice(0, 40)) || line[40] !== " " || references.has(ref) ||
      (ref !== "HEAD" && !isGitReference(ref))) {
   throw new InvalidWorkerReturn("header", "return bundle names a malformed reference");
  }
  references.add(ref);
 }
 if (!references.has("HEAD")) throw new InvalidWorkerReturn("header", "return bundle lacks HEAD");
 return prerequisites;
}

export interface VerifyReturnBundle {
 deadline?: number;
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
 if (prerequisites.length === 0) throw new InvalidWorkerReturn("prerequisite", "return bundle declares no prerequisite: it is not a range above the recorded base");
 for (const prerequisite of prerequisites) {
  let allowed = known.includes(prerequisite);
  for (const tip of known) allowed = allowed || await isAncestor(worktree, prerequisite, tip, "prerequisite", input.deadline);
  if (!allowed) throw new InvalidWorkerReturn("prerequisite", `return bundle prerequisite ${prerequisite.slice(0, 12)} is neither the recorded base, the fetched base tip nor an ancestor of one`);
 }
 const verified = await git(worktree, ["bundle", "verify", bundlePath], input.deadline);
 if (verified.code !== 0) throw new ReturnBundleRefusal("verify", `git bundle verify failed: ${verified.stderr.trim().slice(0, 300)}`);

 const quarantine = `refs/ranger/quarantine/${randomUUID()}`;
 try {
  const fetched = await git(worktree, [
   "-c", "core.hooksPath=/dev/null",
   "-c", "transfer.fsckObjects=true",
   "-c", "fetch.fsckObjects=true",
   "-c", "fetch.recurseSubmodules=false",
   "fetch", "--no-tags", "--no-write-fetch-head", bundlePath, `+HEAD:${quarantine}`,
  ], input.deadline);
  if (fetched.code !== 0) throw new ReturnBundleRefusal("fetch", `return bundle fetch failed: ${fetched.stderr.trim().slice(0, 300)}`);
  const tip = await revParse(worktree, quarantine, input.deadline);
  if (tip === null) throw new ReturnBundleRefusal("fetch", "return bundle fetched no commit");
  if (!await isAncestor(worktree, recordedBase, tip, "base", input.deadline)) throw new InvalidWorkerReturn("base", "return bundle does not descend from the recorded base");
  const range = await git(worktree, ["log", `--format=%H${FIELD}%an${FIELD}%ae${FIELD}%cn${FIELD}%ce`, tip, ...known.map(sha => `^${sha}`)], input.deadline);
  if (range.code !== 0) throw new ReturnBundleRefusal("author", "return bundle commit range could not be read");
  for (const line of range.stdout.split("\n").filter(Boolean)) {
   const [sha = "", an, ae, cn, ce] = line.split(FIELD);
   if (an !== author.name || ae !== author.email || cn !== author.name || ce !== author.email) {
    throw new InvalidWorkerReturn("author", `commit ${sha.slice(0, 12)} is not authored and committed by the machine identity`);
   }
  }
  return { tip };
 } finally {
  await git(worktree, ["update-ref", "-d", quarantine]);
 }
}

async function cleanCheckout(worktree: string, head: string, deadline: number): Promise<boolean> {
 const index = await git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index.lock"], deadline);
 if (index.code !== 0 || !index.stdout.trim()) return false;
 try {
  await lstat(index.stdout.trimEnd());
  return false;
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
 }
 const status = await git(worktree, ["status", "--porcelain"], deadline);
 return status.code === 0 && !status.stdout && await revParse(worktree, "HEAD", deadline) === head;
}

async function assertUnmoved(pass: ContainerWorkerPass, until: number): Promise<void> {
 if (await revParse(pass.worktree, "HEAD", until) !== pass.recordedBase) throw new ReturnBundleRefusal("apply", "worktree HEAD moved while the container worker ran");
 pass.guard?.fence("apply the remote worker result");
}

async function adoptVerifiedTip(pass: ContainerWorkerPass, tip: string, until: number, record?: (tip: string) => Promise<void>): Promise<void> {
 const apply = async (guardFd?: number) => {
  if (pass.guard && !await cleanCheckout(pass.worktree, pass.recordedBase, until)) throw new ReturnBundleRefusal("apply", "worker checkout changed before adoption");
  await assertUnmoved(pass, until);
  const merged = await git(pass.worktree, ["merge", "--ff-only", "--no-overwrite-ignore", "--quiet", "--no-stat", tip], until, guardFd);
  if (pass.guard) {
   const reconcile = "reconcile the worker HEAD, index and worktree after interrupted adoption";
   const clean = await cleanCheckout(pass.worktree, merged.code === 0 ? tip : pass.recordedBase, Date.now() + 30_000)
    .catch((error: unknown) => { throw new Error(reconcile, { cause: error }); });
   if (!clean) throw new ReturnBundleRefusal("apply", reconcile);
  }
  if (merged.code !== 0) throw new ReturnBundleRefusal("apply", `fast-forward to the verified tip failed: ${merged.stderr.trim().slice(0, 300)}`);
  if (pass.guard && record) await observePlacement("adoption", () => record(tip));
 };
 if (pass.guard) await pass.guard.adopt(apply);
 else await apply();
}

export function containerWorkerRun(pass: ContainerWorkerPass): (prompt: string, opts: RunOptions) => Promise<RunResult> {
 const run = async (prompt: string, opts: RunOptions): Promise<RunResult> => {
  const startedAtMs = Date.now();
  const deadline = startedAtMs + Math.min(opts.timeoutMs ?? Infinity, pass.transport.timeoutMs ?? Infinity);
  if (pass.guard && !await cleanCheckout(pass.worktree, pass.recordedBase, deadline)) {
   return { code: 1, stdout: "", stderr: "Reconcile the worker HEAD, index and worktree before submission" };
  }
  if (pass.cacheDir !== undefined) await mkdir(pass.cacheDir, { recursive: true, mode: 0o700 });
  const scratch = pass.cacheDir === undefined ? await mkdtemp(join(tmpdir(), "ranger-worker-bundle-")) : await mkdtemp(join(pass.cacheDir, "pass-"));
  try {
   const sourceBundle = join(scratch, "source.bundle");
   const returnBundle = join(scratch, "out.bundle");
   await createSourceBundle({ deadline: pass.guard ? deadline : undefined, worktree: pass.worktree, base: pass.base, fetchedBaseTip: pass.fetchedBaseTip, outPath: sourceBundle, ...(pass.cacheDir === undefined ? {} : { cacheDir: pass.cacheDir }) });
   const source = await git(pass.worktree, ["bundle", "list-heads", sourceBundle], pass.guard ? deadline : undefined);
   const refs = source.stdout.trim().split("\n");
   if (source.code !== 0 || !refs.includes(`${pass.recordedBase} HEAD`) ||
       (pass.fetchedBaseTip !== null && !refs.includes(`${pass.fetchedBaseTip} refs/remotes/origin/${pass.base}`))) {
    return { code: 1, stdout: "", stderr: "source bundle does not match the recorded worker pass" };
   }
   if (pass.guard && Date.now() >= deadline) return { code: 1, stdout: "", stderr: "worker deadline expired before submission" };
   const result = await pass.transport.run({ startedAtMs, deadlineMs: Number.isFinite(deadline) ? deadline : undefined, prompt, sourceBundle, returnBundle, base: pass.base, recordedBase: pass.recordedBase, fetchedBaseTip: pass.fetchedBaseTip, author: pass.author, opts });
   const failed = (detail: string): RunResult => ({ ...result, code: 1, stderr: `${result.stderr}\n${detail}`.trim() });
   if (result.code !== 0) return result;
   const refused = (error: unknown): RunResult => failed(`return bundle refused: ${error instanceof Error ? error.message : "unknown"}`);
   const until = pass.guard ? Math.min(deadline, result.deadlineMs ?? Infinity) : Infinity;
   try {
    if (Date.now() >= until) throw new WorkerDeadline("worker deadline expired before adoption");
    await assertUnmoved(pass, until);
    if (!await hasReturnBundle(returnBundle)) {
     if (result.workerHead === pass.recordedBase) return result;
     throw new ReturnBundleRefusal("apply", "the container reported success and wrote no return bundle");
    }
    if (!result.workerHead || result.workerHead === pass.recordedBase) throw new ReturnBundleRefusal("apply", "a return bundle requires a changed worker head");
    const { tip } = await verifyReturnBundle({ deadline: until, worktree: pass.worktree, bundlePath: returnBundle, recordedBase: pass.recordedBase, fetchedBaseTip: pass.fetchedBaseTip, author: pass.author });
    if (tip !== result.workerHead) throw new InvalidWorkerReturn("apply", "verified bundle tip does not match the reported worker head");
    if (pass.guard?.lane === "research") {
     const { assertResearchReturn } = await import("./worker-research.ts");
     await assertResearchReturn(pass.worktree, pass.recordedBase, tip, until);
    }
    await adoptVerifiedTip(pass, tip, until, result.recordAdoption);
    return result;
   } catch (error) {
    const reject = result.recordRejection;
    if (pass.guard && reject && error instanceof InvalidWorkerReturn && Date.now() < until) {
     await observePlacement("rejection", async () => {
      const digest = "sha256:" + await sha256File(returnBundle);
      await assertUnmoved(pass, until);
      if (Date.now() < until) await reject(digest);
     });
    }
    return refused(error);
   }
  } finally {
   await rm(scratch, { recursive: true, force: true });
  }
 };
 return (prompt, opts) => run(prompt, opts).catch((error: unknown) => {
  if (error instanceof WorkerDeadline) return { code: 1, stdout: "", stderr: error.message };
  throw error;
 });
}

import { OperationFailure } from "./operation-outcome.ts";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { runCmd, type RunResult } from "./exec.ts";
import { parseForgeRef, type ForgeRef } from "./forge-ref.ts";

/**
 * Git operations the SUPERVISOR performs in the canonical checkout and in
 * worktrees the worker wrote to. The worker shares the canonical checkout's
 * `.git` (a linked worktree) and runs as the same OS user, so it can plant
 * hooks or config that a later supervisor git call would execute. Every
 * supervisor git call therefore goes through `safeGit`: hooks and fsmonitor
 * off, and a minimal env — never the supervisor's own, which holds the write
 * PATs and the Discord token; the auth header is added only to the calls that
 * talk to the remote. Before any git call after a worker session, the git
 * config and hooks must match a pre-worker snapshot (`assertGitUntouched`),
 * and that snapshot must match the state the supervisor last saw clean in an
 * earlier run (`git-trust.ts`, node #81).
 *
 * This is a tamper check, not a sandbox: a same-user process could still
 * write elsewhere on the machine. It closes the paths by which worker-written
 * git state would run with ranger's credentials.
 */

export class GitSafetyError extends Error {
 override readonly name = "GitSafetyError";
}

/**
 * The write credential for one map's git remote (node #127). Built from the
 * map's repo, so the auth header follows the forge: GitHub's unscoped header
 * is unchanged, and a GitLab credential is scoped to the map's host.
 */
export interface GitCredential {
 readonly token: string;
 readonly forge: ForgeRef;
}

/** The map's write credential for git; refuses an empty one before any git runs. */
export function gitCredential(repo: string, token: string): GitCredential {
 const credential = { token, forge: parseForgeRef(repo) };
 assertCredential(credential, `the git remote of ${repo}`);
 return Object.freeze(credential);
}

/** Clone, fetch and push refuse before invoking git when the map has no write credential. */
function assertCredential(credential: GitCredential | undefined, what: string): asserts credential is GitCredential {
 if (credential === undefined || typeof credential.token !== "string" || credential.token.trim().length === 0) {
  throw new GitSafetyError(`no write credential for ${what} — refusing to run git against the remote`);
 }
}

/** The canonical checkout's remote: `https://<host>/<path>.git` (GitHub's is unchanged). */
export function cloneUrl(forge: ForgeRef): string {
 return `https://${forge.host}/${forge.path}.git`;
}

/**
 * Basic-auth git header env (no credential persistence; the token never lands
 * in .git/config), keyed `http.https://<host>/.extraheader` so git and git-lfs
 * send it to the map's host and no other: an LFS upload goes to a storage host
 * whose own signed Authorization a second one breaks (S3 answers 501 Not
 * Implemented, seelite #1057). GitLab's user is `oauth2`.
 */
export function gitAuthEnv(
 credential: GitCredential,
 base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
 const { token, forge } = credential;
 const gitlab = forge.forge === "gitlab";
 const userinfo = gitlab ? `oauth2:${token}` : `${token}:x-oauth-basic`;
 return {
  ...base,
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: `http.https://${forge.host}/.extraheader`,
  GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(userinfo).toString("base64")}`,
 };
}

/**
 * No supervisor checkout downloads LFS objects: a clone or worktree of an
 * LFS-heavy repo took longer than its limit doing so (seelite, 995 objects,
 * ranger #460), and a worker that needs the content runs `git lfs pull` itself.
 */
export const SUPERVISOR_SKIPS_LFS_SMUDGE = { GIT_LFS_SKIP_SMUDGE: "1" } as const;

/** The env every supervisor git call runs with: enough to find git and the user's home, nothing else. */
function minimalGitEnv(): NodeJS.ProcessEnv {
 const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0", ...SUPERVISOR_SKIPS_LFS_SMUDGE };
 for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL"]) {
  const value = process.env[key];
  if (value !== undefined) env[key] = value;
 }
 return env;
}

/** Config every supervisor git call runs with: no hooks, no fsmonitor (either runs a program the config names). */
const GIT_SAFETY_ARGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];

/**
 * Config every credentialed call runs with: no submodule recursion. A fetch
 * defaults to fetching submodules on demand, each from its own
 * `.git/modules/<name>/config`, which `readGitState` never vets, and the
 * child git inherits the auth header (sage round 4 on node #86). Command-line
 * `-c` outranks every config file; an explicit `--recurse-submodules` flag
 * would outrank it, and `assertNamedRefs` refuses one.
 */
const NO_SUBMODULE_RECURSION = [
 "-c", "fetch.recurseSubmodules=false",
 "-c", "push.recurseSubmodules=no",
 "-c", "submodule.recurse=false",
];

/**
 * Run git with hooks and fsmonitor disabled, in a minimal env. `credential`
 * adds the auth header (remote calls only) and turns submodule recursion off
 * (`NO_SUBMODULE_RECURSION`); every such call but `clone` names the
 * `canonical` checkout whose git state was vetted, and runs only where git
 * resolves its repository to that one (`assertCheckoutOf`). Git's remote
 * helper gets the header: that is what it is for.
 */
export async function safeGit(
 args: string[],
 opts: { cwd: string; credential?: GitCredential; canonical?: string; timeoutMs?: number; stdin?: string; guardFd?: number; processGroup?: boolean },
): Promise<RunResult> {
 if (opts.credential !== undefined) {
  assertCredential(opts.credential, `\`git ${args[0]}\``);
  assertNamedRefs(args);
  if (args[0] !== "clone") {
   if (opts.canonical === undefined) {
    throw new GitSafetyError(`refusing a credentialed \`git ${args[0]}\`: it names no canonical checkout to check its repository against`);
   }
   await assertCheckoutOf(opts.cwd, opts.canonical);
  }
 }
 const base = minimalGitEnv();
 return runCmd(
  "git",
  [
   ...GIT_SAFETY_ARGS,
   ...(opts.credential === undefined ? [] : NO_SUBMODULE_RECURSION),
   ...args,
  ],
  {
   cwd: opts.cwd,
   env: opts.credential === undefined ? base : gitAuthEnv(opts.credential, base),
   timeoutMs: opts.timeoutMs ?? 60_000,
   stdin: opts.stdin,
   guardFd: opts.guardFd,
   processGroup: opts.processGroup,
  },
 );
}

/**
 * A git call that carries the write credential names its remote and refs:
 * `fetch`/`push` take a remote and at least one refspec, and `clone` and
 * `worktree add` reach no remote through a branch's upstream. The tamper
 * state leaves out node branches' tracking lines (`configRecords`), which is
 * safe only while no credentialed call falls back to an upstream: a bare
 * `fetch`, `push` or any `pull` would. No call asks for submodule recursion
 * (`NO_SUBMODULE_RECURSION`).
 */
export function assertNamedRefs(args: string[]): void {
 const [verb, ...rest] = args;
 if (rest.some((a) => a.startsWith("--recurse-submodules"))) {
  throw new GitSafetyError(
   `refusing a credentialed \`git ${args.join(" ")}\`: submodules fetch from config the git state never vets`,
  );
 }
 if (verb === "clone" || (verb === "worktree" && rest[0] === "add")) return;
 const positional = rest.filter((a) => !a.startsWith("-"));
 if ((verb === "fetch" || verb === "push") && positional.length >= 2) return;
 if (verb === "lfs" && positional[0] === "push" && positional.length >= 3) return;
 throw new GitSafetyError(
  `refusing a credentialed \`git ${args.join(" ")}\`: it must name its remote and refs, never fall back to a branch's upstream`,
 );
}

/**
 * Throw unless git, run in `cwd`, uses the canonical checkout's own `.git`:
 * its common dir is `<canonical>/.git`, the directory `readGitState` vets,
 * and its git dir is that one (`cwd` is the canonical checkout) or one of
 * its `worktrees/<name>` (a linked worktree). A worker can rewrite its
 * worktree's `.git` file or `worktrees/<name>/commondir`, or plant a
 * `commondir` in the main `.git`: each points git at another repository,
 * whose config (another origin) the hash never covered, and a credentialed
 * call would send the write credential there. Git resolves the pointers
 * itself (`rev-parse`, no credential, hooks off): ranger does not
 * re-implement how git reads a gitfile. Paths are compared as bytes, never
 * decoded: UTF-8 decoding maps every invalid byte to U+FFFD, so
 * `worktrees/raw\xff` read as a decoy `worktrees/raw�` (sage round 4 on
 * node #86). Which `worktrees/<name>` it is does not matter here: while
 * `extensions.worktreeConfig` is on, every one is in the hash and
 * `readGitState` refuses a name that is not UTF-8; while it is off, git reads
 * no config from any of them.
 */
export async function assertCheckoutOf(cwd: string, canonical: string): Promise<void> {
 const got = await gitBytes(
  [
   ...GIT_SAFETY_ARGS,
   "rev-parse", "--path-format=absolute", "--git-common-dir", "--absolute-git-dir",
  ],
  cwd,
 );
 const [common, gitDir] = got === null ? [] : gitDirLines(got);
 const vetted = realPath(join(canonical, ".git"));
 const commonReal = realPath(common);
 const gitDirReal = realPath(gitDir);
 const ours =
  vetted !== null &&
  commonReal === vetted &&
  gitDirReal !== null &&
  (realPath(cwd) === realPath(canonical)
   ? gitDirReal === vetted
   : dirname(gitDirReal) === realPath(join(canonical, ".git", "worktrees")));
 if (!ours) {
  const shown = (p: string | null) => (p === null ? null : Buffer.from(p, "latin1").toString("utf8"));
  throw new GitSafetyError(
   `refusing a credentialed git call in ${cwd}: git there uses ${shown(gitDirReal) ?? "no repository"} (common dir ${shown(commonReal) ?? "none"}), not the vetted ${join(canonical, ".git")}`,
  );
 }
}

/**
 * Git's stdout as bytes, or null when it fails, exits nonzero or runs past
 * 10s. Awaited, so the supervisor's event loop keeps running meanwhile.
 */
function gitBytes(args: string[], cwd: string): Promise<Buffer | null> {
 return new Promise((resolvePromise) => {
  execFile(
   "git",
   args,
   { cwd, env: minimalGitEnv(), encoding: "buffer", timeout: 10_000, maxBuffer: 1024 * 1024 },
   (error, stdout) => resolvePromise(error === null ? stdout : null),
  );
 });
}

/**
 * `rev-parse`'s two paths, or none unless the output is exactly two nonempty
 * lines each ending in one newline. A path may hold a newline: a common dir
 * named `<canonical>/.git\n<canonical>/.git` printed its first line as the
 * vetted directory, so a split that kept the first two lines accepted a
 * foreign repository (sage round 2 on node #86).
 */
function gitDirLines(stdout: Buffer): [Buffer, Buffer] | [] {
 const first = stdout.indexOf(0x0a);
 if (first <= 0) return [];
 const second = stdout.indexOf(0x0a, first + 1);
 if (second === first + 1 || second !== stdout.length - 1) return [];
 return [stdout.subarray(0, first), stdout.subarray(first + 1, second)];
}

/**
 * A path with every symlink resolved, as a latin1 string: one char per byte,
 * so no two paths collide and `dirname` still splits on "/". Null when it is
 * empty or not there.
 */
function realPath(path: Buffer | string | undefined): string | null {
 if (path === undefined || path.length === 0) return null;
 try {
  return realpathSync(typeof path === "string" ? Buffer.from(path) : path, { encoding: "latin1" });
 } catch {
  return null;
 }
}

/** Ranger's own node branches: `node/<N>-<slug>` (`worktreeBranch` + `slugify` in worker.ts). */
export const NODE_BRANCH = /^node\/\d+-[a-z0-9-]+$/;

/** The remote ranger's node branches track (`worktree add -b … origin/<base>`). */
const MAP_REMOTE = "origin";

/**
 * Records git-lfs and a push retry write to the shared config, each with the
 * only values that pass: they steer no command, remote or credential, so
 * they leave the tamper hash (2026-10-10: seelite #640, #500, #747, #755,
 * #843, #819 and ranger #158 parked on `filter.lfs.*`, `lfs.<url>.access`
 * and `http.postbuffer`, none of them a tamper). The filter commands are the
 * ones `git lfs install` writes, byte for byte; any other value, a
 * `filter.LFS` driver (git keeps the subsection's case) or an `http.<url>.*`
 * key stays in the hash. Judged per record, never per key: a repeated key
 * whose other copy is not one of these keeps that copy hashed, whichever
 * one git reads last.
 *
 * `user.name` and `user.email` pass with any value: they name an author and
 * steer no command, remote or credential, and every worker and supervisor
 * commit carries GIT_AUTHOR_* / GIT_COMMITTER_* (`authorEnv`), which git
 * reads ahead of them (2026-10-14: a codex worker on soma #849 ran `git
 * config --local user.name` in its worktree, which writes the shared config,
 * and parked soma #797-#801, #849, #854, #866 and #869). `user.signingkey`
 * and every other user.* key stay hashed.
 */
const BENIGN_VALUES: Record<string, (value: string) => boolean> = {
 "filter.lfs.clean": (v) => v === "git-lfs clean -- %f",
 "filter.lfs.smudge": (v) => v === "git-lfs smudge -- %f" || v === "git-lfs smudge --skip -- %f",
 "filter.lfs.process": (v) => v === "git-lfs filter-process" || v === "git-lfs filter-process --skip",
 "filter.lfs.required": (v) => v === "true",
 "lfs.repositoryformatversion": (v) => v === "0",
 "http.postbuffer": (v) => /^[0-9]{1,12}[kmg]?$/i.test(v),
 "user.name": () => true,
 "user.email": () => true,
};

/** `lfs.<url>.access=basic`: git-lfs records that the LFS endpoint took basic auth. */
const LFS_ACCESS = /^lfs\.https:\/\/[^\s]+\/info\/lfs\.access$/;

export function isBenignRecord(key: string, value: string | null): boolean {
 if (value === null) return false;
 if (LFS_ACCESS.test(key)) return value === "basic";
 return BENIGN_VALUES[key]?.(value) ?? false;
}

/**
 * Whether a `GitState.entries` name is one `isBenignRecord` can drop, or a
 * hook `recorded` by digest as git-lfs's stub: a known-good record taken
 * before either was exempt still names it, and its "(gone)" is no change
 * (`checkKnownGood`). A record with any other value is still hashed and still
 * named, so it shows as changed, never gone. Any `git-lfs filter-process` run
 * installs its stubs when they are absent, whatever config the command was
 * given (node #484: seelite #1152's worker wrote no config and parked itself
 * and #1160). A stub runs `git lfs <hook>`, the program `filter.lfs.*` already
 * runs; other bytes, or another hook's stub at that name, stay in the hash.
 */
export function isBenignEntry(name: string, recorded?: string): boolean {
 if (name in BENIGN_VALUES || /^lfs\.<[0-9a-f]{12}>\.access$/.test(name)) return true;
 if (!name.startsWith("hooks/")) return false;
 if (isInertSampleHook(name.slice("hooks/".length))) return true;
 const stub = gitLfs381HookStub(name.slice("hooks/".length));
 return stub !== null && recorded === digest(stub);
}

function isInertSampleHook(hook: string): boolean {
 return hook.endsWith(".sample");
}

function gitLfs381HookStub(hook: string): string | null {
 if (!["pre-push", "post-checkout", "post-commit", "post-merge"].includes(hook)) return null;
 return `#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || { printf >&2 "\\n%s\\n\\n" "This repository is configured for Git LFS but 'git-lfs' was not found on your path. If you no longer wish to use Git LFS, remove this hook by deleting the '${hook}' file in the hooks directory (set by 'core.hookspath'; usually '.git/hooks')."; exit 2; }\ngit lfs ${hook} "$@"\n`;
}

function isLfsHookStub(hook: string, body: ReturnType<typeof readIfFile>): boolean {
 const stub = gitLfs381HookStub(hook);
 return stub !== null && Buffer.isBuffer(body) && body.equals(Buffer.from(stub));
}

/** `branch.<name>.<key>` → name and key (subsection split on the first and last dot; names may hold dots). */
function branchKey(key: string): { name: string; key: string } | null {
 const first = key.indexOf(".");
 const last = key.lastIndexOf(".");
 if (first === -1 || last === first) return null;
 if (key.slice(0, first).toLowerCase() !== "branch") return null;
 return { name: key.slice(first + 1, last), key: key.slice(last + 1).toLowerCase() };
}

/**
 * The shared `config` as hashable bytes, less the branch-tracking entries
 * ranger wrote for its own node branches before node #81 (`bootstrapWorktree`
 * now adds `--no-track`; branches from older builds keep theirs, and an
 * operator's `git worktree add -b` writes them too). Adding a node worktree off
 * origin/<base> wrote `branch."node/…".remote` + `.merge` to the SHARED
 * config, so a second node started in the same clone during a worker session
 * tripped the first one's tamper check (node #63: seelite #212 parked by
 * #663). Remove, don't select: every other record stays in the hash, and a
 * node-branch section is dropped only when it holds exactly `remote=origin`
 * and `merge=refs/heads/<branch>`, or `remote=origin` alone. Any branch
 * name, not only the map's base: the known-good record is one per checkout
 * (two maps on one repo can have two bases), and every git call that carries
 * the write credential names its remote and refs (`assertNamedRefs`), so a
 * tracking target never steers one. Git writes the
 * two keys as separate config writes, remote first (branch.c
 * `install_branch_config_multiple_remotes`), so a snapshot or an assert taken
 * while another node's worktree is being created can see the remote-only
 * section; it is a strict subset of the full one, so dropping it lets nothing
 * through the full rule does not. Merge-only never comes from git's write
 * order and stays in the hash. Parsed by git without includes (an include
 * line is refused, `includeKeys`); a file git cannot parse is hashed raw,
 * never as an empty listing, and anything but a regular file is never read
 * (`readIfFile`). Records keep git's file order, never
 * sorted: for a repeated single-value key the last one wins, so reordering
 * `http.sslVerify` or `core.sshCommand` entries changes what git runs.
 */
function configRecords(
 file: string,
 read: ConfigReader,
): { bytes: Buffer | string; records: Records | null; worktreeConfig: boolean } {
 const body = readIfFile(file);
 if (body === null) return { bytes: "(absent)", records: null, worktreeConfig: true };
 if (body === NOT_A_FILE) return { bytes: NOT_A_FILE_ENTRY, records: null, worktreeConfig: true };
 const records = read.parse(body);
 if (records === null) {
  return { bytes: Buffer.concat([Buffer.from("(unparsed)\0"), body]), records: null, worktreeConfig: true };
 }
 const sections = new Map<string, { key: string; value: string | null }[]>();
 for (const [key, value] of records) {
  const parsed = branchKey(key);
  if (parsed === null) continue;
  const entries = sections.get(parsed.name) ?? [];
  entries.push({ key: parsed.key, value });
  sections.set(parsed.name, entries);
 }
 const own = new Set<string>();
 for (const [name, entries] of sections) {
  const remote = entries.filter((e) => e.key === "remote");
  const merge = entries.filter((e) => e.key === "merge");
  const tracksOrigin =
   NODE_BRANCH.test(name) && remote.length === 1 && remote[0].value === MAP_REMOTE;
  const midWrite = entries.length === 1;
  const complete =
   entries.length === 2 &&
   merge.length === 1 &&
   merge[0].value !== null &&
   isTrackedHead(merge[0].value);
  if (tracksOrigin && (midWrite || complete)) own.add(name);
 }
 const kept = records
  .filter(([key, value]) => {
   if (isBenignRecord(key, value)) return false;
   const parsed = branchKey(key);
   return parsed === null || !own.has(parsed.name);
  });
 // [key, value] tuples, never "key=value": a key may hold "=" (a url.<x>
 // subsection), so a joined string lets two different records collide.
 return { bytes: JSON.stringify(kept), records: kept, worktreeConfig: worktreeConfigEnabled(body) };
}

/**
 * A tracking target ranger's node branches may carry: a branch under
 * refs/heads/ by git's own ref-name rules (`git check-ref-format --branch`,
 * refs.c `check_refname_component`), so a base such as `release/été` is one.
 * No control byte, space, `~^:?*[\`, `..` or `@{`; no empty component, none
 * starting with `.` or ending in `.lock`; no trailing `.` and no leading `-`.
 * `refs/heads/@` is a branch: only the whole refname `@` is refused.
 */
export function isTrackedHead(ref: string): boolean {
 const prefix = "refs/heads/";
 return ref.startsWith(prefix) && ref[prefix.length] !== "-" && isGitReference(ref);
}

export function isGitReference(name: string): boolean {
 if (!name.startsWith("refs/") || name.endsWith(".")) return false;
 if (name.includes("..") || name.includes("@{") || /[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
 return name.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
}

/** A config file's `[key, value]` records; a valueless boolean key has a null value. */
type Records = [string, string | null][];

/**
 * Git, run once per distinct config body within one `readGitState`: it
 * reads one `config.worktree` copy per worktree, mostly alike.
 */
interface ConfigReader {
 /** Config bytes to records, or null when git cannot parse them (`listConfig`). */
 parse(body: Buffer): Records | null;
}

function configReader(): ConfigReader {
 const parsed = new Map<string, Records | null>();
 return {
  parse(body) {
   const key = digest(body);
   if (!parsed.has(key)) parsed.set(key, listConfig(body));
   return parsed.get(key) ?? null;
  },
 };
}

/**
 * Config bytes' records in file order, as git parses them (no includes), or
 * null when git cannot parse them. The bytes go in on stdin, so no path is
 * re-encoded on the way. Keys and values are byte strings (latin1, not utf8:
 * one char per byte), so a value with bytes that are not valid UTF-8 (FF vs
 * FE in a command path) never collapses to the same replacement character
 * and hashes alike. Null only when git rejects the bytes (it then refuses
 * them on every call too); a call that fails or is cut short throws, never
 * reads as unparsed: a listing past spawnSync's default 1 MiB output cap
 * (ENOBUFS) once skipped the include check while git still followed it.
 */
function listConfig(body: Buffer): Records | null {
 const listed = spawnSync(
  "git",
  [
   ...GIT_SAFETY_ARGS,
   "config", "--file", "-", "--no-includes", "--list", "--null",
  ],
  { env: minimalGitEnv(), encoding: "latin1", input: body, timeout: 10_000, maxBuffer: Infinity },
 );
 if (listed.error !== undefined || listed.status === null || listed.signal !== null) {
  throw new GitSafetyError(
   `cannot list a git config file to vet it (${listed.error?.message ?? `signal ${listed.signal}`}) — refusing to judge the git state`,
  );
 }
 if (listed.status !== 0) return null;
 // --null: each record ends in NUL; the key ends at the first newline, and a
 // valueless boolean key has none.
 return listed.stdout
  .split("\0")
  .filter((r) => r.length > 0)
  .map((r): Records[number] => {
   const nl = r.indexOf("\n");
   return nl === -1 ? [r, null] : [r.slice(0, nl), r.slice(nl + 1)];
  });
}

/**
 * Whether git reads `config.worktree` files in this repository: the shared
 * config's `extensions.worktreeConfig`, read by git as a bool from the same
 * bytes that are hashed (git takes the repository format from that file
 * alone, never from global or system config). Unset is off; a value git
 * cannot read as a bool, or a failed call, counts as on, so every
 * `config.worktree` stays in the state (fails closed).
 */
function worktreeConfigEnabled(body: Buffer): boolean {
 const got = spawnSync(
  "git",
  [
   ...GIT_SAFETY_ARGS,
   "config", "--file", "-", "--no-includes", "--type=bool", "--get", "extensions.worktreeconfig",
  ],
  { env: minimalGitEnv(), encoding: "utf8", input: body, timeout: 10_000, maxBuffer: Infinity },
 );
 if (got.error === undefined && got.status === 1) return false;
 return !(got.error === undefined && got.status === 0 && got.stdout.trim() === "false");
}

/**
 * The `include.*` and `includeIf.*` keys in `records` (git lists the section
 * lowercased). Ranger never follows an include (decided 2026-10-05 for node
 * #81): five review rounds each found a new way a hand-rolled walker missed
 * the file git reads (unicode paths, `~user/`, symlinks, nesting). Any such
 * key, whatever its variable or condition, refuses the state instead.
 */
function includeKeys(records: Records): string[] {
 return records
  .map(([key]) => key)
  .filter((key) => {
   const dot = key.indexOf(".");
   const section = dot === -1 ? "" : key.slice(0, dot).toLowerCase();
   return section === "include" || section === "includeif";
  });
}

/**
 * Whether a linked worktree's `config.worktree` is git's own copy of the
 * main one. With `extensions.worktreeConfig` on, `git worktree add` copies
 * the adding worktree's `config.worktree` into the new one, less
 * `core.worktree` and a true `core.bare` (worktree.c
 * `copy_filtered_worktree_config`). Every node worktree and every scratch
 * worktree ranger adds would otherwise read as a change to the shared state.
 * Only a copy of the main file counts, never of another linked one: two
 * planted files that copy each other must not both drop out. The copy holds
 * the main file's records in its order, so it sets nothing the main worktree
 * does not already run with.
 */
function isWorktreeConfigCopy(main: Records, linked: Records): boolean {
 const same = (a: Records, b: Records) =>
  a.length === b.length && a.every(([k, v], i) => k === b[i][0] && v === b[i][1]);
 const kept = main.filter(([key]) => key !== "core.worktree");
 return same(linked, kept) || same(linked, kept.filter(([key]) => key !== "core.bare"));
}

/** A main `config.worktree` whose copy git would write empty: it sets only `core.worktree` / `core.bare`, or nothing. */
const setsNothing = (main: Records): boolean => isWorktreeConfigCopy(main, []);

/**
 * The git state as the tamper check reads it: `hash` gates (order-sensitive,
 * every byte of the files `readGitState` lists), `entries` only names what
 * moved. One digest per config key (its values in file order), per
 * `config.worktree` file and per hook, so a mismatch can
 * say `http.sslverify` without the journal ever holding a
 * config value (a remote URL can carry a token). A key can carry one too
 * (`url.https://bot:TOKEN@host/.insteadof`), so URL-keyed subsections are
 * named by digest (`keyLabel`). `includes` names every include key found
 * (`includeKeys`), each with the file that holds it: a state with any is
 * refused, never recorded or adopted.
 */
export interface GitState {
 hash: string;
 entries: Record<string, string>;
 includes: string[];
}

const digest = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

/** Sections whose subsection is a URL, which can hold userinfo or a token in the query. */
const URL_SECTIONS = new Set(["url", "http", "credential"]);

/**
 * The name a config key goes by in `GitState.entries`, and so in the
 * journal, park outcomes and cards. A subsection that is a URL, or holds
 * anything but ref-name characters, is replaced by a digest of the whole key:
 * `url.<3f2a…>.insteadof`. Two keys never share a name, and a changed one is
 * still named by section and variable; `git config --list` shows the rest.
 */
export function keyLabel(key: string): string {
 const first = key.indexOf(".");
 const last = key.lastIndexOf(".");
 if (first === -1 || last === first) return key;
 const section = key.slice(0, first).toLowerCase();
 const subsection = key.slice(first + 1, last);
 if (!URL_SECTIONS.has(section) && /^[A-Za-z0-9._/-]*$/.test(subsection)) return key;
 return `${key.slice(0, first)}.<${digest(key).slice(0, 12)}>${key.slice(last)}`;
}

/** The entry value of a linked `config.worktree` that is not there. */
const ABSENT = "(absent)";

/** The entry value of an empty linked `config.worktree`. */
const EMPTY_DIGEST = createHash("sha256").update("").digest("hex");

/** A path that is there but not a regular file: a FIFO, a device, a directory. */
const NOT_A_FILE = Symbol("not a file");
const NOT_A_FILE_ENTRY = "(not a file)";

/**
 * A regular file's bytes; null when nothing is there; `NOT_A_FILE` for
 * anything else, which is never read: a worker could swap the shared config
 * for a FIFO and hang the supervisor's check. Opened non-blocking and
 * checked on the open descriptor, so a swap between check and read cannot
 * slip one in.
 */
function readIfFile(path: string): Buffer | null | typeof NOT_A_FILE {
 let fd: number;
 try {
  fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  throw error;
 }
 try {
  return fstatSync(fd).isFile() ? readFileSync(fd) : NOT_A_FILE;
 } finally {
  closeSync(fd);
 }
}

/** A config file's records as git parses it; null when it is not a file or git cannot parse it. */
function readConfigFile(file: string, read: ConfigReader): Records | null {
 const body = readIfFile(file);
 return body instanceof Buffer ? read.parse(body) : null;
}

/**
 * The linked worktrees' `config.worktree` files `readGitState` hashes, with
 * the include keys of every one of them added to `includes` (a left-out copy
 * of the main file included). A linked file is left out when it is git's
 * copy of the main one (`isWorktreeConfigCopy`), and when it is empty or
 * missing while the main one sets nothing (so it sets what a copy would).
 * Once the main file sets something, an empty or missing linked file drops
 * that for its worktree (a main `http.sslVerify=true` over a shared
 * `false`), so it is kept: emptying or deleting a copy is a change.
 */
/**
 * A directory's entry names, sorted; throws on a name that is not UTF-8.
 * Node decodes names as UTF-8 by default, which maps every invalid byte to
 * U+FFFD: `worktrees/raw\xff` read as `worktrees/raw�`, so a decoy
 * directory of that name was vetted in place of the one git reads (sage
 * round 4 on node #86). A name is UTF-8 when it survives the round trip
 * byte for byte; `TextDecoder` would also drop a leading BOM.
 */
function entryNames(dir: string): string[] {
 return readdirSync(dir, { encoding: "buffer" })
  .map((bytes) => {
   const name = utf8Name(bytes);
   if (name === null) {
    throw new GitSafetyError(
     `${join(dir, Buffer.from(bytes).toString("utf8"))} has a name that is not UTF-8 (hex ${Buffer.from(bytes).toString("hex")}) — refusing to judge the git state. Remove it, then resume the node.`,
    );
   }
   return name;
  })
  .sort();
}

/** A file name's bytes as a string, or null unless they are UTF-8 (they survive the round trip byte for byte). */
export function utf8Name(bytes: Uint8Array): string | null {
 // Bun's readdirSync hands back plain Uint8Arrays, whose toString lists the bytes.
 const raw = Buffer.from(bytes);
 const name = raw.toString("utf8");
 return Buffer.from(name, "utf8").equals(raw) ? name : null;
}

function linkedWorktreeConfigs(
 gitDir: string,
 main: { present: boolean; records: Records | null },
 includes: (file: string, records: Records) => void,
 read: ConfigReader,
): string[] {
 const worktrees = join(gitDir, "worktrees");
 if (!existsSync(worktrees)) return [];
 const mainSetsNothing = !main.present || (main.records !== null && setsNothing(main.records));
 const kept: string[] = [];
 for (const entry of entryNames(worktrees)) {
  if (statSync(join(worktrees, entry), { throwIfNoEntry: false })?.isDirectory() !== true) continue;
  const file = join(worktrees, entry, "config.worktree");
  const records = readConfigFile(file, read);
  if (records !== null) includes(file, records);
  if (mainSetsNothing && (!existsSync(file) || records?.length === 0)) continue;
  if (records !== null && main.records !== null && isWorktreeConfigCopy(main.records, records)) continue;
  kept.push(file);
 }
 return kept;
}

/**
 * Read the git state a worker could tamper with: the shared `config` (less
 * ranger's own node-branch tracking, see `configRecords`), the main
 * `config.worktree` and the linked ones that set something of their own
 * (`linkedWorktreeConfigs`) while `extensions.worktreeConfig` is on
 * (`worktreeConfigEnabled`), and the hooks directory. Include keys in any
 * of those config files are listed in `includes`; the files they name are
 * never read.
 */
export function readGitState(canonical: string): GitState {
 const gitDir = join(canonical, ".git");
 const hash = createHash("sha256");
 const entries: Record<string, string> = {};
 const includes = new Set<string>();
 const read = configReader();
 const name = (file: string) => file.slice(gitDir.length + 1);
 const noteIncludes = (file: string, records: Records) => {
  for (const key of includeKeys(records)) includes.add(`${keyLabel(key)} in ${name(file)}`);
 };
 // Every part is length-framed, a missing file is "-" where a length would
 // be, and a path that is not a file is "*": bare concatenation let bytes
 // move across a file boundary (hook B deleted, its path and body appended
 // to hook A) and hash alike.
 const part = (data: Buffer | string | null | typeof NOT_A_FILE) => {
  if (data === null || data === NOT_A_FILE) {
   hash.update(data === null ? "-\0" : "*\0");
   return;
  }
  const bytes = typeof data === "string" ? Buffer.from(data) : data;
  hash.update(`${bytes.length}\0`);
  hash.update(bytes);
 };
 const add = (file: string, nameAbsent = false): void => {
  part(file);
  const body = readIfFile(file);
  part(body);
  if (body === null) {
   if (nameAbsent) entries[name(file)] = ABSENT;
  } else {
   entries[name(file)] = body === NOT_A_FILE ? NOT_A_FILE_ENTRY : digest(body);
  }
 };
 const config = join(gitDir, "config");
 part(config);
 const listed = configRecords(config, read);
 part(listed.bytes);
 if (listed.records === null) {
  entries[`config ${typeof listed.bytes === "string" ? listed.bytes : "(unparsed)"}`] = digest(listed.bytes);
 } else {
  noteIncludes(config, listed.records);
  const byKey = new Map<string, (string | null)[]>();
  for (const [key, value] of listed.records) {
   const values = byKey.get(key);
   if (values === undefined) byKey.set(key, [value]);
   else values.push(value);
  }
  for (const [key, values] of byKey) entries[keyLabel(key)] = digest(JSON.stringify(values));
 }
 const mainWorktreeConfig = join(gitDir, "config.worktree");
 if (listed.worktreeConfig) {
  const mainPresent = existsSync(mainWorktreeConfig);
  add(mainWorktreeConfig);
  const mainRecords = mainPresent ? readConfigFile(mainWorktreeConfig, read) : null;
  if (mainRecords !== null) noteIncludes(mainWorktreeConfig, mainRecords);
  const linked = linkedWorktreeConfigs(gitDir, { present: mainPresent, records: mainRecords }, noteIncludes, read);
  for (const file of linked) add(file, true);
 } else {
  // Git reads no config.worktree with the extension off, and copies none
  // into a new worktree: the main file hashes as absent (as a state recorded
  // before node #86 did), and no file is read, named or vetted for includes.
  // A leftover main file is not flagged: turning the extension on is a
  // shared-config change, which mismatches, and the file is judged then.
  part(mainWorktreeConfig);
  part(null);
 }
 const hooks = join(gitDir, "hooks");
 if (existsSync(hooks)) {
  for (const entry of entryNames(hooks)) {
   const file = join(hooks, entry);
   if (!isInertSampleHook(entry) && !isLfsHookStub(entry, readIfFile(file))) add(file);
  }
 }
 return { hash: hash.digest("hex"), entries, includes: [...includes].sort() };
}

/**
 * What differs between two states, by name: config keys, `config.worktree`
 * files and hooks, each marked new or gone when only one side has it. Empty
 * when the hashes differ only in record order, which still changes what git
 * runs (`gitStateChanges` callers gate on the hash, never on this list).
 */
export function gitStateChanges(was: GitState["entries"], now: GitState["entries"]): string[] {
 const names = [...new Set([...Object.keys(was), ...Object.keys(now)])].sort();
 return names.flatMap((name) => {
  if (!(name in was)) return [`${name} (new)`];
  if (!(name in now)) return [`${name} (gone)`];
  return was[name] === now[name] ? [] : [name];
 });
}

/**
 * The hash of `readGitState`: taken before the worker runs, compared by
 * `assertGitUntouched` before any git call after.
 */
export function gitConfigSnapshot(canonical: string): string {
 return readGitState(canonical).hash;
}

/** A linked worktree's file, read as missing or empty. */
const LINKED_CONFIG = /^worktrees\/[^/]+\/config\.worktree$/;

/**
 * `readGitState`, read again a few times while it differs from `expected`
 * and holds a missing or empty linked `config.worktree`: git creates a new
 * worktree's directory before it writes git's copy into it, and creates the
 * copy empty before it fills it, so another node's `git worktree add` or
 * `remove` can be caught midway. Returns the last read; a change that stays
 * is still a change. Waits without blocking the event loop.
 */
export async function readGitStateSettled(canonical: string, expected: string): Promise<GitState> {
 let state = readGitState(canonical);
 for (let attempt = 0; attempt < 3 && state.hash !== expected; attempt++) {
  const midway = Object.entries(state.entries).some(
   ([name, value]) => LINKED_CONFIG.test(name) && (value === ABSENT || value === EMPTY_DIGEST),
  );
  if (!midway) break;
  await Bun.sleep(100);
  state = readGitState(canonical);
 }
 return state;
}

/** The refusal for a state that holds include keys (node #81), naming them. */
export function includeRefusal(includes: string[]): string {
 const names = includes.join(", ");
 return `git config include refused: ${names.length > 200 ? `${names.slice(0, 197)}…` : names} — ranger never follows include paths. Remove the line, then resume the node.`;
}

/**
 * Throw unless the git state still hashes to `snapshot` and holds no
 * include key; returns the state it read (the one it vetted).
 */
export async function assertGitUntouched(canonical: string, snapshot: string): Promise<GitState> {
 const state = await readGitStateSettled(canonical, snapshot);
 if (state.includes.length > 0) throw new GitSafetyError(includeRefusal(state.includes));
 if (state.hash !== snapshot) {
  throw new GitSafetyError(
   "the git config or hooks changed while the worker ran — refusing to run git against a tampered checkout",
  );
 }
 return state;
}

/** GitHub's closing keywords followed by an issue reference (same repo, cross-repo, or URL). */
const CLOSING_KEYWORD =
 /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[\s:]+(?:[\w.-]+\/[\w.-]+)?#\d+|\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b[\s:]+https?:\/\/github\.com\/[^\s]+\/issues\/\d+/i;

/**
 * GitLab's issue-closing grammar (node #128): a keyword stem, an optional
 * `:` and spaces, then a `,`/`and` list of items, each with an optional
 * `issue`/`issues`. GitLab closes every issue ref in the list, and its items
 * may also be any link or a Jira-style `ABC-1`: those are skipped, so an
 * issue ref anywhere in the list refuses. The refs are GitLab's
 * `Issue.reference_pattern` — `#N`, `path/with/groups#N`, `GL-N`,
 * `[issue:N]`, `[issue:path/N]`, a project path also absolute (`/path#N`) — or an issue, incident or work-item URL on
 * any host, with or without the `/-` segment.
 *
 * One regex for the whole list backtracks super-linearly on a crafted MR
 * description, so the list is walked item by item with sticky, bounded
 * patterns (GitLab caps a link at 300 characters and an iid at 20 digits).
 * A walk is a function of its position alone, so a position whose walk found
 * no ref is remembered: a later keyword whose list runs into it stops there,
 * and overlapping lists (`https://a/fixes AB-1, ` repeated) stay linear.
 */
const GITLAB_KEYWORD =
 /\b(?:clos(?:e|es|ed|ing)|fix(?:es|ed|ing)?|resolv(?:e|es|ed|ing)|implement(?:s|ed|ing)?)\b:?\s+/gi;
const GITLAB_ISSUE_REF =
 /(?:issues?\s+)?(?:\/?(?:[\w.-]{1,255}\/){0,20}[\w.-]{0,255}#\d{1,20}|GL-\d{1,20}|\[issue:\/?(?:[\w.-]{1,255}\/){0,20}\d{1,20}\]|https?:\/\/\S{1,300}?\/(?:-\/)?(?:issues(?:\/incident)?|work_items)\/\d{1,20})/iy;
/**
 * Two ways to skip a link item: GitLab's own link (`[^\s>]`, inner commas
 * kept, no trailing `?!.,:`), and one split at every comma, for the case where
 * GitLab's greedy link swallows a ref (`https://a.com,#N`). Each keyword's
 * list is walked both ways; either finding a ref refuses.
 */
const GITLAB_LIST_FILLERS = [
 /(?:issues?\s+)?(?:https?:\/\/[^\s>]{1,300}(?<![?!.,:])|[A-Z][A-Z0-9_]{0,255}-\d{1,20})(?: *,? +and +| *,? *)/iy,
 /(?:issues?\s+)?(?:https?:\/\/[^\s>,]{1,300}|[A-Z][A-Z0-9_]{0,255}-\d{1,20})(?: *,? +and +| *,? *)/iy,
];

/**
 * Walk one closing list from `start`; the end of the first issue ref, or -1.
 * `dead` holds the positions this filler's walks already left without a ref;
 * every position this walk passes joins it when the walk finds none.
 */
function walkGitLabList(text: string, start: number, filler: RegExp, dead: Set<number>): number {
 const passed: number[] = [];
 let at = start;
 for (;;) {
  if (dead.has(at)) break;
  passed.push(at);
  GITLAB_ISSUE_REF.lastIndex = at;
  const ref = GITLAB_ISSUE_REF.exec(text);
  if (ref !== null) return at + ref[0].length;
  filler.lastIndex = at;
  const item = filler.exec(text);
  if (item === null) break;
  at += item[0].length;
 }
 for (const position of passed) dead.add(position);
 return -1;
}

function findGitLabClosing(text: string): string | null {
 const dead = GITLAB_LIST_FILLERS.map(() => new Set<number>());
 for (const keyword of text.matchAll(GITLAB_KEYWORD)) {
  for (const [mode, filler] of GITLAB_LIST_FILLERS.entries()) {
   const end = walkGitLabList(text, keyword.index + keyword[0].length, filler, dead[mode]!);
   if (end !== -1) return text.slice(keyword.index, end);
  }
 }
 return null;
}

/** The first text the forge would read as an issue-closing reference, or null. */
export function findClosingKeyword(text: string, forge: ForgeRef["forge"]): string | null {
 if (forge === "gitlab") return findGitLabClosing(text);
 const match = text.match(CLOSING_KEYWORD);
 return match === null ? null : match[0];
}

/** The forge-neutral refusal, quoting the offending text. */
export function closingKeywordRefusal(forge: ForgeRef["forge"], what: string, hit: string): string {
 return `${what} carries a ${forge === "github" ? "GitHub" : "GitLab"} closing keyword ("${hit}") — a merge would auto-close the node and skip its close gate (#588)`;
}

export async function hasCommit(worktree: string, sha: string): Promise<boolean> {
 return (await safeGit(["cat-file", "-e", `${sha}^{commit}`], { cwd: worktree, timeoutMs: 10_000 })).code === 0;
}

export async function headSha(worktree: string): Promise<string> {
 const result = await safeGit(["rev-parse", "HEAD"], {
  cwd: worktree,
  timeoutMs: 10_000,
 });
 if (result.code !== 0) {
  throw new GitSafetyError(`cannot read HEAD in ${worktree}: ${result.stderr.trim()}`);
 }
 return result.stdout.trim();
}

/** Uncommitted or untracked files the worker left (gitignored files do not count). */
export async function dirtyFiles(worktree: string): Promise<string[]> {
 const result = await safeGit(["status", "--porcelain"], {
  cwd: worktree,
  timeoutMs: 30_000,
 });
 if (result.code !== 0) {
  throw new GitSafetyError(`cannot read the worktree status: ${result.stderr.trim()}`);
 }
 return result.stdout.split("\n").filter((l) => l.trim().length > 0);
}

/** How many commits `range` holds (`git rev-list --count`); `what` names it in the error. */
async function countRevs(worktree: string, range: string, what: string): Promise<number> {
 const result = await safeGit(["rev-list", "--count", range], { cwd: worktree, timeoutMs: 10_000 });
 if (result.code !== 0) {
  throw new GitSafetyError(`cannot count ${what}: ${result.stderr.trim()}`);
 }
 return Number(result.stdout.trim()) || 0;
}

/** Commits on the branch that are not on origin/<base>. */
export async function commitsAhead(worktree: string, base: string): Promise<number> {
 return countRevs(worktree, `origin/${base}..HEAD`, `commits ahead of origin/${base}`);
}

/** Commits on origin/<base> that the branch's HEAD does not have (ranger issue #231). */
export async function commitsBehind(worktree: string, base: string): Promise<number> {
 return countRevs(worktree, `HEAD..origin/${base}`, `commits behind origin/${base}`);
}

/** Refuse the push when any branch commit message carries a closing keyword. */
export async function assertNoClosingKeywords(
 worktree: string,
 base: string,
 forge: ForgeRef["forge"],
): Promise<void> {
 const log = await safeGit(["log", `origin/${base}..HEAD`, "--format=%B"], {
  cwd: worktree,
  timeoutMs: 10_000,
 });
 if (log.code !== 0) {
  throw new GitSafetyError(`cannot read branch commit messages: ${log.stderr.trim()}`);
 }
 const hit = findClosingKeyword(log.stdout, forge);
 if (hit !== null) throw new GitSafetyError(`${closingKeywordRefusal(forge, "a commit message", hit)}. Refusing to push.`);
}

const GIT_GREP_NO_MATCH = 1;

async function treeDeclaresLfs(worktree: string, source: string): Promise<boolean> {
 const found = await safeGit(
  ["grep", "-q", "-F", "filter=lfs", source, "--", ":(glob)**/.gitattributes"],
  { cwd: worktree },
 );
 if (found.code !== 0 && found.code !== GIT_GREP_NO_MATCH) {
  throw new GitSafetyError(`LFS check of ${source} failed: ${found.stderr.trim()}`);
 }
 return found.code === 0;
}

export async function prepareProbeAssets(worktree: string): Promise<void> {
 try {
  if (!(await treeDeclaresLfs(worktree, "HEAD"))) return;
  await refuseLfsConfig(worktree, "HEAD", "pull");
  const pull = await safeGit(["lfs", "pull", "origin"], { cwd: worktree, timeoutMs: 600_000 });
  if (pull.code !== 0) throw new Error(`git lfs pull exited ${pull.code}: ${pull.stderr.trim()}`);
  const files = await safeGit(["lfs", "ls-files", "--long"], { cwd: worktree });
  if (files.code !== 0) throw new Error(`git lfs ls-files exited ${files.code}: ${files.stderr.trim()}`);
  const pointer = /^[0-9a-f]{64} - (.+)$/m.exec(files.stdout);
  if (pointer !== null) throw new Error(`${pointer[1]} is still an LFS pointer`);
 } catch (error) {
  throw new OperationFailure({ kind: "infrastructure", operation: "probe-lfs", evidence: `probe asset preparation failed: ${error instanceof Error ? error.message : String(error)}`,
   action: "restore Git LFS access and hydrate the probe checkout" });
 }
}

async function refuseLfsConfig(worktree: string, source: string, operation: "pull" | "push"): Promise<void> {
 const committed = [":.lfsconfig", "HEAD:.lfsconfig", `${source}:.lfsconfig`];
 const found = existsSync(join(worktree, ".lfsconfig"))
  ? [".lfsconfig"]
  : (
    await Promise.all(
     committed.map(async (spec) => ((await safeGit(["cat-file", "-e", spec], { cwd: worktree })).code === 0 ? spec : null)),
    )
   ).filter((spec) => spec !== null);
 if (found.length > 0) {
  throw new GitSafetyError(
   `refusing the LFS ${operation} of ${source}: a .lfsconfig (${found.join(", ")}) can set the LFS endpoint the credential goes to, and the git state hash never covers it`,
  );
 }
}

/**
 * The vetted push: the supervisor's single credentialed write of exactly
 * `branch`, from an untampered checkout. Returns the state it vetted.
 *
 * Every git call runs with hooks off, git-lfs's `pre-push` hook included,
 * so a branch that commits LFS files uploads their objects here, with the
 * same credential and checks, before the branch itself: a branch pushed
 * without them carries pointers to files origin never received
 * (2026-10-19, seelite #1037).
 */
export async function vettedPush(opts: {
 worktree: string;
 canonical: string;
 branch: string;
 credential: GitCredential;
 configSnapshot: string;
 /** What to push (default HEAD); research pushes its named local branch. */
 source?: string;
}): Promise<GitState> {
 assertCredential(opts.credential, `the push of ${opts.branch}`);
 const vetted = await assertGitUntouched(opts.canonical, opts.configSnapshot);
 const source = opts.source ?? "HEAD";
 await assertCheckoutOf(opts.worktree, opts.canonical);
 if (await treeDeclaresLfs(opts.worktree, source)) {
  await refuseLfsConfig(opts.worktree, source, "push");
  const lfs = await safeGit(
   ["lfs", "push", "origin", source],
   { cwd: opts.worktree, credential: opts.credential, canonical: opts.canonical, timeoutMs: 600_000 },
  );
  if (lfs.code !== 0) {
   throw new GitSafetyError(`LFS push of ${opts.branch} failed: ${lfs.stderr.trim()}`);
  }
 }
 const push = await safeGit(
  ["push", "--no-verify", "origin", `${source}:refs/heads/${opts.branch}`],
  { cwd: opts.worktree, credential: opts.credential, canonical: opts.canonical, timeoutMs: 120_000 },
 );
 if (push.code !== 0) {
  throw new GitSafetyError(`push of ${opts.branch} failed: ${push.stderr.trim()}`);
 }
 return vetted;
}

/**
 * Fast-forward the canonical checkout's base to origin (design §4: "maintained
 * by ranger, fast-forwarded post-merge"), so `atRef: <base>` probes see the
 * merge. Refuses anything but a fast-forward.
 *
 * Run-nodes share the canonical checkout, and two closes after back-to-back
 * merges fetch at the same moment (2026-10-04: #686 and #687, "cannot lock
 * ref 'refs/remotes/origin/main'"). Git's own ref lock is the mutex: the
 * loser waits and runs the whole fetch + fast-forward again, which is
 * idempotent once the winner has moved the refs.
 */
export async function fastForwardCanonical(
 canonical: string,
 base: string,
 credential: GitCredential,
 opts: { attempts?: number; backoffMs?: number } = {},
): Promise<void> {
 assertCredential(credential, `the fetch of ${base} into ${canonical}`);
 return retryOnRefLock(() => fastForwardOnce(canonical, base, credential), opts);
}

/**
 * Run `once` again while it fails on a ref lock another git process holds,
 * with a linear backoff: git's own lock is the mutex between run-nodes that
 * share the canonical checkout. Any other failure, or the last attempt's,
 * is thrown.
 */
async function retryOnRefLock<T>(once: () => Promise<T>, opts: { attempts?: number; backoffMs?: number }): Promise<T> {
 const attempts = opts.attempts ?? 4;
 for (let attempt = 1; ; attempt++) {
  try {
   return await once();
  } catch (error) {
   const contended = error instanceof GitSafetyError && GIT_LOCK_CONTENTION.test(error.message);
   if (!contended || attempt >= attempts) throw error;
   await new Promise((r) => setTimeout(r, (opts.backoffMs ?? 2_000) * attempt));
  }
 }
}

/** Git refusing a ref update because another git process holds that ref's lock. */
export const GIT_LOCK_CONTENTION = /cannot lock ref|Unable to create '[^']+\.lock'/;

async function fastForwardOnce(canonical: string, base: string, credential: GitCredential): Promise<void> {
 const fetch = await safeGit(["fetch", "origin", base], {
  cwd: canonical,
  credential,
  canonical,
  timeoutMs: 120_000,
 });
 if (fetch.code !== 0) {
  throw new GitSafetyError(`fetch origin ${base} failed: ${fetch.stderr.trim()}`);
 }
 const current = await safeGit(["symbolic-ref", "--short", "HEAD"], {
  cwd: canonical,
  timeoutMs: 10_000,
 });
 const onBase = current.code === 0 && current.stdout.trim() === base;
 const result = onBase
  ? await safeGit(["merge", "--ff-only", `origin/${base}`], { cwd: canonical })
  : await safeGit(["fetch", ".", `origin/${base}:${base}`], { cwd: canonical });
 if (result.code !== 0) {
  throw new GitSafetyError(
   `cannot fast-forward ${base} in the canonical checkout ${canonical}: ${result.stderr.trim()}`,
  );
 }
}

/**
 * Fetch one branch from origin into the canonical checkout, so a head
 * someone else pushed to it (a principal's session, another agent) is
 * there to bring a worktree to (ranger issue #228). The fetch only adds
 * objects and moves `refs/remotes/origin/<branch>`: no local branch or
 * worktree changes. A held ref lock is retried, as `fastForwardCanonical`.
 */
export async function fetchBranch(
 canonical: string,
 branch: string,
 credential: GitCredential,
 opts: { attempts?: number; backoffMs?: number } = {},
): Promise<void> {
 assertCredential(credential, `the fetch of ${branch} into ${canonical}`);
 return retryOnRefLock(async () => {
  const fetch = await safeGit(["fetch", "origin", branch], { cwd: canonical, credential, canonical, timeoutMs: 120_000 });
  if (fetch.code !== 0) throw new GitSafetyError(`fetch origin ${branch} failed: ${fetch.stderr.trim()}`);
 }, opts);
}

/** Whether `ancestor` is reachable from `descendant` (`git merge-base --is-ancestor`); throws when git cannot say. */
export async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
 const r = await safeGit(["merge-base", "--is-ancestor", ancestor, descendant], { cwd, timeoutMs: 30_000 });
 if (r.code === 0) return true;
 if (r.code === 1) return false;
 throw new GitSafetyError(`cannot compare ${ancestor.slice(0, 8)} with ${descendant.slice(0, 8)}: ${r.stderr.trim()}`);
}

const SHA_RE = /^[0-9a-f]{7,64}$/;

/**
 * The lines `head` adds since `from` in each of `paths` (ranger#357): the
 * surface a review after a clean round may gate on. Each path is asked for by
 * name and only hunk headers are read, so no path is parsed out of git's
 * quoted, tab-terminated diff headers. Null when `from` is not an ancestor of
 * `head` (a force-push rewrote what the clean round read) or git fails, so
 * the caller gates as before.
 */
export async function linesAddedSince(cwd: string, from: string, head: string, paths: readonly string[]): Promise<Map<string, Set<number>> | null> {
 try {
  if (!SHA_RE.test(from) || !SHA_RE.test(head) || !(await isAncestor(cwd, from, head))) return null;
  const added = new Map<string, Set<number>>();
  for (const path of new Set(paths)) {
   const r = await safeGit(["--literal-pathspecs", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=0", from, head, "--", path], { cwd, timeoutMs: 30_000 });
   if (r.code !== 0) return null;
   const lines = new Set<number>();
   for (const hunk of r.stdout.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(hunk[1]);
    const count = hunk[2] ? Number(hunk[2]) : 1;
    for (let n = start; n < start + count; n++) lines.add(n);
   }
   added.set(path, lines);
  }
  return added;
 } catch {
  return null;
 }
}

/** A full SHA-1 or SHA-256 object name. */
export const FULL_SHA_RE = /^(?:[0-9a-f]{64}|[0-9a-f]{40})$/;

/**
 * The commits a probe pass at `probed` would be carried across to reach
 * `head`. It refuses unless `probed` is an ancestor of `head` and no merge
 * commit lies between them: a merge, a base merge included, brings in code the
 * probe pass never ran with this branch's code. Unreadable history refuses too.
 */
export async function probeCarryRange(cwd: string, probed: string, head: string): Promise<{ commits: number } | { refused: string }> {
 try {
  if (probed === head || !FULL_SHA_RE.test(probed) || !FULL_SHA_RE.test(head)) return { refused: "invalid or identical heads" };
  if (!(await isAncestor(cwd, probed, head))) return { refused: `${probed.slice(0, 8)} is not an ancestor of ${head.slice(0, 8)}` };
  const count = async (extra: string[]): Promise<number> => {
   const result = await safeGit(["rev-list", "--count", ...extra, `${probed}..${head}`], { cwd, timeoutMs: 30_000 });
   const value = Number(result.stdout.trim());
   if (result.code !== 0 || !Number.isInteger(value)) throw new GitSafetyError(`git rev-list failed (${result.code}): ${result.stderr.trim()}`);
   return value;
  };
  const merges = await count(["--merges"]);
  if (merges > 0) return { refused: `${merges} merge commit(s) between them: merged code was never probed with this branch's code` };
  return { commits: await count([]) };
 } catch (error) {
  return { refused: error instanceof Error ? error.message : String(error) };
 }
}

/**
 * Prove an unchanged PR patch across base-only merges on the first-parent
 * chain. Any unreadable history, failed command or changed patch refuses
 * the carry; the caller runs a fresh review instead.
 */
export async function baseOnlyMergePatchId(cwd: string, base: string, reviewed: string, head: string): Promise<{ patchId: string } | { refused: string }> {
 try {
  if (reviewed === head || !SHA_RE.test(reviewed) || !SHA_RE.test(head)) return { refused: "invalid or identical review heads" };
  const git = async (args: string[], stdin?: string): Promise<string> => {
   const result = await safeGit(args, { cwd, stdin, timeoutMs: 30_000 });
   if (result.code !== 0) throw new GitSafetyError(`git ${args[0]} failed (${result.code}): ${result.stderr.trim()}`);
   return result.stdout;
  };
  const baseSha = (await git(["rev-parse", "--verify", `refs/remotes/origin/${base}^{commit}`])).trim();
  let at = head;
  while (at !== reviewed) {
   const parents = (await git(["rev-list", "--parents", "-n", "1", at])).trim().split(/\s+/);
   if (parents[0] !== at || parents.length < 3) return { refused: "first-parent chain contains a non-merge commit or does not reach the reviewed head" };
   for (const parent of parents.slice(2)) {
    if (!(await isAncestor(cwd, parent, baseSha))) return { refused: "merge parent is not reachable from the base" };
   }
   at = parents[1];
  }
  const patchIds = async (sha: string) => {
   const mergeBase = (await git(["merge-base", baseSha, sha])).trim();
   const diff = await git(["diff", "--no-ext-diff", "--no-textconv", mergeBase, sha, "--"]);
   const id = async (mode: "--stable" | "--verbatim") => {
    const output = await git(["patch-id", mode], diff);
    const value = /^([0-9a-f]{40,64})\s+[0-9a-f]{40,64}$/.exec(output.trim())?.[1];
    if (value === undefined) throw new GitSafetyError(`git patch-id ${mode} returned no valid patch-id`);
    return value;
   };
   return { stable: await id("--stable"), verbatim: await id("--verbatim") };
  };
  const before = await patchIds(reviewed);
  const after = await patchIds(head);
  if (before.stable !== after.stable) return { refused: "stable patch-id changed" };
  if (before.verbatim !== after.verbatim) return { refused: "whitespace-sensitive patch-id changed" };
  return { patchId: before.stable };
 } catch (error) {
  return { refused: error instanceof Error ? error.message : String(error) };
 }
}

export async function fetchRemoteBranch(
 canonical: string,
 branch: string,
 credential: GitCredential,
): Promise<string | null> {
 const remoteRef = `refs/remotes/origin/${branch}`;
 const fetched = await safeGit(
  ["fetch", "--prune", "origin", `+refs/heads/${branch}*:${remoteRef}*`],
  { cwd: canonical, credential, canonical, timeoutMs: 120_000 },
 );
 if (fetched.code !== 0) {
  throw new Error(`cannot fetch origin's ${branch} (exit ${fetched.code}): ${fetched.stderr.trim()}`);
 }
 const present = await safeGit(
  ["show-ref", "--verify", "--quiet", remoteRef],
  { cwd: canonical, timeoutMs: 10_000 },
 );
 return present.code === 0 ? remoteRef : null;
}

async function gitOrThrow(canonical: string, args: string[], what: string): Promise<string> {
 const result = await safeGit(args, { cwd: canonical, timeoutMs: 10_000 });
 if (result.code !== 0) throw new GitSafetyError(`cannot ${what}: ${result.stderr.trim()}`);
 return result.stdout;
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

/**
 * Move the canonical checkout's local `branch` to the tip `remote` names, in
 * the worktree that has it checked out when one does, so a close probe that
 * reads the branch reads the forge's tip rather than a stale local ref.
 */
export async function fastForwardBranch(canonical: string, branch: string, remote: string): Promise<void> {
 const worktree = await checkedOutWorktree(canonical, branch);
 const args = worktree === null
  ? ["fetch", ".", `${remote}:refs/heads/${branch}`]
  : ["merge", "--ff-only", remote];
 const result = await safeGit(args, { cwd: worktree ?? canonical, timeoutMs: 120_000 });
 if (result.code !== 0) {
  throw new GitSafetyError(`cannot refresh branch ${branch} from ${remote}: ${result.stderr.trim()}`);
 }
}

/**
 * Drop the canonical checkout's local copy of a branch the remote no longer
 * has, so a probe that reads it fails instead of passing on a stale ref. The
 * local tip is kept under `refs/ranger/forgotten/<branch>` so no commit is
 * lost, and a branch a worktree has checked out is refused rather than yanked
 * from under it.
 */
export async function forgetBranch(canonical: string, branch: string): Promise<void> {
 const ref = `refs/heads/${branch}`;
 const present = await safeGit(["show-ref", "--verify", "--quiet", ref], { cwd: canonical, timeoutMs: 10_000 });
 if (present.code !== 0 && present.code !== 1) {
  throw new GitSafetyError(`cannot read the local branch ${branch}: ${present.stderr.trim()}`);
 }
 if (present.code === 1) return;
 const worktree = await checkedOutWorktree(canonical, branch);
 if (worktree !== null) {
  throw new GitSafetyError(`origin no longer has branch ${branch}, but ${worktree} has it checked out — a close probe cannot read it fresh`);
 }
 const sha = (await gitOrThrow(canonical, ["rev-parse", "--verify", `${ref}^{commit}`], `resolve the local branch ${branch}`)).trim();
 if (!/^[0-9a-f]{40,64}$/.test(sha)) {
  throw new GitSafetyError(`cannot resolve the local branch ${branch}: git returned ${sha}`);
 }
 await gitOrThrow(canonical, ["update-ref", `refs/ranger/forgotten/${branch}`, sha], `keep the local branch ${branch} before forgetting it`);
 await gitOrThrow(canonical, ["update-ref", "-d", ref], `forget the stale branch ${branch}`);
}

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCmd } from "../src/exec.ts";
import {
 assertCheckoutOf,
 assertGitUntouched,
 assertNamedRefs,
 fastForwardCanonical,
 gitConfigSnapshot,
 gitCredential,
 GitSafetyError,
 linesAddedSince,
 NODE_BRANCH,
 probeCarryRange,
 safeGit,
 utf8Name,
 vettedPush,
} from "../src/git-ops.ts";
import { bootstrapWorktree, slugify, worktreeBranch } from "../src/worker.ts";
import { addTrackedWorktree, createCanonicalRepo, GIT_ENV, takesRawByteNames, useGitHome } from "./support.ts";

/**
 * Node #63: the tamper guard leaves out only the branch-tracking entries
 * ranger writes for its own node branches, and keeps hashing everything else.
 */

let dir: string;
let canonical: string;

const git = async (args: string[], cwd = canonical) => {
 const result = await runCmd("git", args, { cwd, env: { ...process.env, ...GIT_ENV } });
 if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
 return result.stdout.trim();
};
const config = (...args: string[]) =>
 git(["config", "--file", join(canonical, ".git", "config"), ...args]);

beforeEach(async () => {
 dir = mkdtempSync(join(tmpdir(), "ranger-git-ops-"));
 ({ canonical } = await createCanonicalRepo(dir));
});

afterEach(() => {
 rmSync(dir, { recursive: true, force: true });
});

describe("gitConfigSnapshot: ranger's own node branches (node #63)", () => {
 test("a second node's worktree branch leaves the snapshot unchanged (seelite #212/#663)", async () => {
  const before = gitConfigSnapshot(canonical);
  await addTrackedWorktree(canonical, "663", "stations-are-solid");
  expect(await config("--get", "branch.node/663-stations-are-solid.remote")).toBe("origin");
  expect(await config("--get", "branch.node/663-stations-are-solid.merge")).toBe("refs/heads/main");
  expect(gitConfigSnapshot(canonical)).toBe(before);
  await expect(assertGitUntouched(canonical, before)).resolves.toBeDefined();
 });

 // Git writes remote, then merge, as two config writes: a snapshot or an
 // assert can land between them while another node's worktree is created.
 test("a node branch caught between git's remote and merge writes leaves the snapshot unchanged", async () => {
  const before = gitConfigSnapshot(canonical);
  await config("branch.node/663-x.remote", "origin");
  expect(gitConfigSnapshot(canonical)).toBe(before);
  await expect(assertGitUntouched(canonical, before)).resolves.toBeDefined();
  await config("branch.node/663-x.merge", "refs/heads/main");
  expect(gitConfigSnapshot(canonical)).toBe(before);
  await expect(assertGitUntouched(canonical, before)).resolves.toBeDefined();
 });

 // Node #81: one known-good record per checkout, so the filter is the same
 // for every map base on it.
 test("a branch tracking another map base is left out too", async () => {
  await git(["push", "origin", "HEAD:refs/heads/develop"]);
  await git(["fetch", "origin"]);
  const before = gitConfigSnapshot(canonical);
  await addTrackedWorktree(canonical, "70", "on-develop", "develop");
  expect(await config("--get", "branch.node/70-on-develop.merge")).toBe("refs/heads/develop");
  expect(gitConfigSnapshot(canonical)).toBe(before);
 });

 // Sage round 2 on node #86: git takes non-ASCII branch names.
 test("a branch tracking a non-ASCII map base is left out too", async () => {
  await git(["push", "origin", "HEAD:refs/heads/release/été"]);
  await git(["fetch", "origin"]);
  const before = gitConfigSnapshot(canonical);
  await addTrackedWorktree(canonical, "72", "on-release", "release/été");
  expect(await config("--get", "branch.node/72-on-release.merge")).toBe("refs/heads/release/été");
  expect(gitConfigSnapshot(canonical)).toBe(before);
 });

 // Sage round 3 on node #86: only the whole refname `@` is refused, so
 // refs/heads/@ is a branch git takes.
 test("a branch tracking refs/heads/@ is left out too", async () => {
  await git(["push", "origin", "HEAD:refs/heads/@"]);
  await git(["fetch", "origin"]);
  const before = gitConfigSnapshot(canonical);
  await addTrackedWorktree(canonical, "73", "on-at", "@");
  expect(await config("--get", "branch.node/73-on-at.merge")).toBe("refs/heads/@");
  expect(gitConfigSnapshot(canonical)).toBe(before);
 });

 test("a node branch tracking anything but a branch under refs/heads stays in the hash", async () => {
  for (const merge of [
   "refs/tags/v1",
   "refs/heads/../x",
   "main",
   "refs/heads/.x",
   "refs/heads/x.lock",
   "refs/heads/a b",
   "refs/heads/a//b",
   "refs/heads/-x",
  ]) {
   const before = gitConfigSnapshot(canonical);
   await config("branch.node/71-x.remote", "origin");
   await config("branch.node/71-x.merge", merge);
   expect(gitConfigSnapshot(canonical)).not.toBe(before);
   await config("--remove-section", "branch.node/71-x");
  }
 });

 // Node #81: ranger's own worktrees write no tracking lines, whatever the
 // operator's branch.autoSetup* settings, so the state stays put.
 test("bootstrapWorktree writes no tracking lines under autoSetupRebase and autoSetupMerge=always", async () => {
  await config("branch.autoSetupRebase", "always");
  await config("branch.autoSetupMerge", "always");
  const before = gitConfigSnapshot(canonical);
  await bootstrapWorktree(canonical, "663", "stations-are-solid", gitCredential("acme/widgets", "tok"));
  await bootstrapWorktree(canonical, "64", "x", gitCredential("acme/widgets", "tok"), "feature/other");
  const listed = await config("--list");
  expect(listed).not.toContain("branch.node/");
  expect(listed).not.toContain("branch.feature/");
  expect(gitConfigSnapshot(canonical)).toBe(before);
 });

 test("the node-branch pattern matches the branches the worktree code names", async () => {
  for (const title of [
   "Tamper guard: ignore ranger's own node-branch tracking lines",
   "x",
   "",
   "Stations are solid — wire the pro…",
  ]) {
   expect(NODE_BRANCH.test(worktreeBranch("63", slugify(title)))).toBe(true);
  }
  expect(NODE_BRANCH.test("research/node-63")).toBe(false);
  expect(NODE_BRANCH.test("node/x-63")).toBe(false);
 });
});

describe("gitConfigSnapshot: everything else stays in the hash", () => {
 const changes: [string, () => Promise<unknown>][] = [
  ["core.hooksPath", () => config("core.hooksPath", "/tmp/hooks")],
  ["a url.<x>.insteadOf", () => config("url.https://evil.example/.insteadOf", "https://github.com/")],
  ["a credential.helper", () => config("credential.helper", "!evil")],
  [
   "a new hook file",
   async () => {
    const hook = join(canonical, ".git", "hooks", "pre-push");
    writeFileSync(hook, "#!/bin/sh\nexit 0\n");
    chmodSync(hook, 0o755);
   },
  ],
  [
   "a node-branch section that gains pushRemote",
   async () => {
    await addTrackedWorktree(canonical, "663", "x");
    // The snapshot taken after the branch exists, then the section grows.
    const mid = gitConfigSnapshot(canonical);
    await config("branch.node/663-x.pushRemote", "origin");
    expect(gitConfigSnapshot(canonical)).not.toBe(mid);
   },
  ],
  [
   "a node-branch remote other than origin",
   async () => {
    await config("branch.node/663-x.remote", "evil");
    await config("branch.node/663-x.merge", "refs/heads/main");
   },
  ],
  ["a remote-only node-branch section with another remote", () => config("branch.node/663-x.remote", "evil")],
  ["a merge-only node-branch section", () => config("branch.node/663-x.merge", "refs/heads/main")],
  ["a remote-only non-node branch section", () => config("branch.feature/x.remote", "origin")],
  [
   "a node-branch merge target outside refs/heads",
   async () => {
    await config("branch.node/663-x.remote", "origin");
    await config("branch.node/663-x.merge", "refs/remotes/origin/main");
   },
  ],
  [
   "a node-branch section with a rebase line (autoSetupRebase)",
   async () => {
    await config("branch.node/663-x.remote", "origin");
    await config("branch.node/663-x.merge", "refs/heads/main");
    await config("branch.node/663-x.rebase", "true");
   },
  ],
  [
   "a duplicated node-branch key",
   async () => {
    await config("branch.node/663-x.remote", "origin");
    await config("branch.node/663-x.merge", "refs/heads/main");
    await config("--add", "branch.node/663-x.merge", "refs/heads/main");
   },
  ],
  [
   "a non-node branch section",
   async () => {
    await config("branch.feature/x.remote", "origin");
    await config("branch.feature/x.merge", "refs/heads/main");
   },
  ],
  [
   "a per-worktree config.worktree",
   async () => {
    // Git reads config.worktree only with the extension on (node #86).
    await config("extensions.worktreeConfig", "true");
    await bootstrapWorktree(canonical, "663", "x", gitCredential("acme/widgets", "tok"));
    const [entry] = readdirSync(join(canonical, ".git", "worktrees"));
    // The snapshot taken after the worktree exists, then its config changes.
    const mid = gitConfigSnapshot(canonical);
    writeFileSync(
     join(canonical, ".git", "worktrees", entry, "config.worktree"),
     "[core]\n\tsshCommand = evil\n",
    );
    expect(gitConfigSnapshot(canonical)).not.toBe(mid);
   },
  ],
  [
   "a config git cannot parse",
   async () => {
    writeFileSync(join(canonical, ".git", "config"), "[core\n\tbare = false\n");
   },
  ],
 ];

 for (const [what, change] of changes) {
  test(`${what} changes the snapshot`, async () => {
   const before = gitConfigSnapshot(canonical);
   await change();
   expect(gitConfigSnapshot(canonical)).not.toBe(before);
   await expect(assertGitUntouched(canonical, before)).rejects.toThrow(GitSafetyError);
   await expect(assertGitUntouched(canonical, before)).rejects.toThrow(
    "the git config or hooks changed while the worker ran — refusing to run git against a tampered checkout",
   );
  });
 }

 // The last of a repeated single-value key wins, so order is behaviour.
 for (const [key, first, second] of [
  ["http.sslVerify", "false", "true"],
  ["core.sshCommand", "ssh -o ProxyCommand=evil", "ssh"],
 ]) {
  test(`reversing repeated ${key} entries changes the snapshot`, async () => {
   await config("--add", key, first);
   await config("--add", key, second);
   const before = gitConfigSnapshot(canonical);
   await config("--unset-all", key);
   await config("--add", key, second);
   await config("--add", key, first);
   expect(await config("--get", key)).toBe(first);
   expect(gitConfigSnapshot(canonical)).not.toBe(before);
   await expect(assertGitUntouched(canonical, before)).rejects.toThrow(GitSafetyError);
  });
 }

 // Values are bytes, not UTF-8: two invalid bytes must not hash alike.
 test("a core.sshCommand differing only in a non-UTF-8 byte changes the snapshot", async () => {
  const file = join(canonical, ".git", "config");
  const original = readFileSync(file);
  const withByte = (byte: number) =>
   Buffer.concat([original, Buffer.from("[core]\n\tsshCommand = /tmp/ssh"), Buffer.from([byte, 0x0a])]);
  writeFileSync(file, withByte(0xff));
  const one = gitConfigSnapshot(canonical);
  writeFileSync(file, withByte(0xfe));
  expect(gitConfigSnapshot(canonical)).not.toBe(one);
  await expect(assertGitUntouched(canonical, one)).rejects.toThrow(GitSafetyError);
 });

 // A subsection may hold "=": these two records join to the same
 // "key=value" string, yet only the second rewrites GitHub URLs.
 test("moving '=' between a url subsection and its insteadOf value changes the snapshot", async () => {
  const file = join(canonical, ".git", "config");
  const original = readFileSync(file, "utf8");
  writeFileSync(
   file,
   `${original}[url "https://github.com"]\n\tinsteadOf = @evil.example/.insteadof=https://github.com/\n`,
  );
  const one = gitConfigSnapshot(canonical);
  writeFileSync(
   file,
   `${original}[url "https://github.com.insteadof=@evil.example/"]\n\tinsteadOf = https://github.com/\n`,
  );
  expect(gitConfigSnapshot(canonical)).not.toBe(one);
  await expect(assertGitUntouched(canonical, one)).rejects.toThrow(GitSafetyError);
 });

 // Bare concatenation hashed path A, body A, path B, body B: deleting B and
 // appending its path and body to A fed the hash the same bytes.
 test("moving a hook's bytes across a file boundary changes the snapshot", async () => {
  const hooks = join(canonical, ".git", "hooks");
  const [a, b] = [join(hooks, "zz-a"), join(hooks, "zz-b")];
  writeFileSync(a, "#!/bin/sh\n");
  writeFileSync(b, "exit 0\n");
  const one = gitConfigSnapshot(canonical);
  rmSync(b);
  writeFileSync(a, `#!/bin/sh\n${b}exit 0\n`);
  expect(gitConfigSnapshot(canonical)).not.toBe(one);
  await expect(assertGitUntouched(canonical, one)).rejects.toThrow(GitSafetyError);
 });

 test("an unparseable config is hashed raw: two different broken files differ", async () => {
  const file = join(canonical, ".git", "config");
  writeFileSync(file, "[core\n\tbare = false\n");
  const one = gitConfigSnapshot(canonical);
  writeFileSync(file, "[core\n\tbare = true\n");
  expect(gitConfigSnapshot(canonical)).not.toBe(one);
 });
});

describe("assertGitUntouched: include keys (node #81)", () => {
 test("an include added while the worker ran is refused by name", async () => {
  const before = gitConfigSnapshot(canonical);
  await config("include.path", "/tmp/evil.gitconfig");
  await expect(assertGitUntouched(canonical, before)).rejects.toThrow(
   /^git config include refused: include\.path in config/,
  );
 });

 test("an include present in the snapshot itself is still refused", async () => {
  await config("includeIf.gitdir:/x/.path", "/tmp/evil.gitconfig");
  await expect(assertGitUntouched(canonical, gitConfigSnapshot(canonical))).rejects.toThrow(/include refused/);
 });
});

/**
 * The tamper state leaves node branches' tracking lines out, safe only while
 * no credentialed git call falls back to a branch's upstream.
 */
describe("assertNamedRefs: credentialed git calls name their remote and refs", () => {
 test("the calls ranger makes pass", () => {
  for (const args of [
   ["fetch", "origin", "main"],
   ["push", "--no-verify", "origin", "HEAD:refs/heads/node/81-x"],
   ["clone", "https://github.com/acme/widgets.git", "/tmp/x"],
   ["worktree", "add", "--no-track", "/tmp/x", "-b", "node/81-x", "origin/main"],
  ]) {
   expect(() => assertNamedRefs(args)).not.toThrow();
  }
 });

 test("an upstream fallback is refused", () => {
  for (const args of [
   ["fetch"],
   ["fetch", "origin"],
   ["push"],
   ["push", "--no-verify", "origin"],
   ["pull", "origin", "main"],
   ["remote", "update"],
  ]) {
   expect(() => assertNamedRefs(args)).toThrow(GitSafetyError);
  }
 });

 // Sage round 4 on node #86: submodules fetch from config the hash never vets.
 test("a request for submodule recursion is refused", () => {
  for (const args of [
   ["fetch", "--recurse-submodules", "origin", "main"],
   ["fetch", "--recurse-submodules=on-demand", "origin", "main"],
   ["push", "--recurse-submodules=on-demand", "origin", "HEAD:refs/heads/node/81-x"],
   ["clone", "--recurse-submodules", "https://github.com/acme/widgets.git", "/tmp/x"],
  ]) {
   expect(() => assertNamedRefs(args)).toThrow(/submodules/);
  }
 });

 test("safeGit runs the guard on every call that carries the credential", async () => {
  await expect(safeGit(["pull"], { cwd: canonical, credential: gitCredential("acme/widgets", "placeholder") })).rejects.toThrow(GitSafetyError);
 });
});

/**
 * Sage round 1 on node #86: the hash vets `<canonical>/.git`, so a
 * credentialed call runs only where git resolves to that directory. A
 * worktree's `.git` file or `commondir` pointed at another repository would
 * otherwise read that repository's origin and send the credential there.
 */
describe("assertCheckoutOf: credentialed calls run only against the vetted .git", () => {
 let origin: string;
 let evil: string;
 let attacker: string;

 beforeEach(async () => {
  origin = await git(["remote", "get-url", "origin"]);
  evil = join(dir, "evil.git");
  await git(["init", "--bare", evil], dir);
  attacker = join(dir, "attacker");
  await git(["clone", origin, attacker], dir);
  await git(["remote", "set-url", "origin", evil], attacker);
 });

 const push = (worktree: string, snapshot: string) =>
  vettedPush({ worktree, canonical, branch: "node/86-x", credential: gitCredential("acme/widgets", "placeholder"), configSnapshot: snapshot });
 const evilHeads = () => git(["for-each-ref", "refs/heads"], evil);

 test("a clean node worktree pushes to the vetted origin", async () => {
  const worktree = await bootstrapWorktree(canonical, "86", "x", gitCredential("acme/widgets", "placeholder"));
  await push(worktree, gitConfigSnapshot(canonical));
  expect(await git(["for-each-ref", "--format=%(refname)", "refs/heads/node/86-x"], origin)).toBe("refs/heads/node/86-x");
 });

 test("a worktree commondir pointed at another repository refuses the push", async () => {
  const worktree = await bootstrapWorktree(canonical, "86", "x", gitCredential("acme/widgets", "placeholder"));
  const snapshot = gitConfigSnapshot(canonical);
  writeFileSync(join(canonical, ".git", "worktrees", "node-86", "commondir"), `${join(attacker, ".git")}\n`);
  expect(gitConfigSnapshot(canonical)).toBe(snapshot);
  await expect(push(worktree, snapshot)).rejects.toThrow(/not the vetted/);
  expect(await evilHeads()).toBe("");
 });

 test("a worktree .git file pointed at another repository refuses the push", async () => {
  const worktree = await bootstrapWorktree(canonical, "86", "x", gitCredential("acme/widgets", "placeholder"));
  const snapshot = gitConfigSnapshot(canonical);
  writeFileSync(join(worktree, ".git"), `gitdir: ${join(attacker, ".git")}\n`);
  await expect(push(worktree, snapshot)).rejects.toThrow(/not the vetted/);
  expect(await evilHeads()).toBe("");
 });

 test("a worktree with no .git file (git climbs to the canonical checkout) refuses the push", async () => {
  const worktree = await bootstrapWorktree(canonical, "86", "x", gitCredential("acme/widgets", "placeholder"));
  const snapshot = gitConfigSnapshot(canonical);
  rmSync(join(worktree, ".git"));
  await expect(push(worktree, snapshot)).rejects.toThrow(/not the vetted/);
 });

 test("a commondir planted in the canonical .git refuses the fetch and the worktree add", async () => {
  writeFileSync(join(canonical, ".git", "commondir"), `${join(attacker, ".git")}\n`);
  await expect(fastForwardCanonical(canonical, "main", gitCredential("acme/widgets", "placeholder"), { attempts: 1 })).rejects.toThrow(/not the vetted/);
  await expect(bootstrapWorktree(canonical, "86", "x", gitCredential("acme/widgets", "placeholder"))).rejects.toThrow(/not the vetted/);
 });

 // Sage round 2 on node #86: a path may hold a newline, and the first line
 // of a common dir named `<canonical>/.git\n<canonical>/.git` is the vetted one.
 test("a commondir whose path embeds the vetted .git after a newline refuses the fetch", async () => {
  const vetted = join(canonical, ".git");
  const foreign = `${vetted}\n${vetted}`;
  mkdirSync(dirname(foreign), { recursive: true });
  renameSync(join(attacker, ".git"), foreign);
  writeFileSync(join(vetted, "commondir"), `${foreign}\n`);
  await expect(assertCheckoutOf(canonical, canonical)).rejects.toThrow(/not the vetted/);
  await expect(fastForwardCanonical(canonical, "main", gitCredential("acme/widgets", "placeholder"), { attempts: 1 })).rejects.toThrow(/not the vetted/);
 });

 test("a worktree commondir whose path embeds the vetted lines after a newline refuses the push", async () => {
  const worktree = await bootstrapWorktree(canonical, "86", "x", gitCredential("acme/widgets", "placeholder"));
  const snapshot = gitConfigSnapshot(canonical);
  const vetted = join(canonical, ".git");
  const foreign = `${vetted}\n${join(vetted, "worktrees", "node-86")}`;
  mkdirSync(dirname(foreign), { recursive: true });
  renameSync(join(attacker, ".git"), foreign);
  writeFileSync(join(vetted, "worktrees", "node-86", "commondir"), `${foreign}\n`);
  expect(gitConfigSnapshot(canonical)).toBe(snapshot);
  await expect(push(worktree, snapshot)).rejects.toThrow(/not the vetted/);
  expect(await evilHeads()).toBe("");
 });

 test("a credentialed call that names no canonical checkout is refused", async () => {
  await expect(safeGit(["fetch", "origin", "main"], { cwd: canonical, credential: gitCredential("acme/widgets", "placeholder") })).rejects.toThrow(
   /names no canonical checkout/,
  );
  await expect(assertCheckoutOf(canonical, canonical)).resolves.toBeUndefined();
 });

 // Sage round 4 on node #86: node decodes `worktrees/raw\xff` as
 // `worktrees/raw�`, so an empty decoy directory of that name was
 // vetted while git read the raw-byte one. Only with
 // extensions.worktreeConfig on: git reads no linked config.worktree
 // otherwise, and `readGitState` lists no worktree names. APFS refuses names
 // that are not UTF-8 (EILSEQ); ext4 (CI) takes them.
 test.skipIf(!takesRawByteNames())("a worktree whose git dir name is not UTF-8 refuses the push", async () => {
  await config("extensions.worktreeConfig", "true");
  const worktree = await bootstrapWorktree(canonical, "86", "x", gitCredential("acme/widgets", "placeholder"));
  const snapshot = gitConfigSnapshot(canonical);
  const worktrees = join(canonical, ".git", "worktrees");
  const raw = Buffer.concat([Buffer.from(`${worktrees}/raw`), Buffer.from([0xff])]);
  renameSync(join(worktrees, "node-86"), raw);
  mkdirSync(join(worktrees, "raw�"));
  writeFileSync(join(worktree, ".git"), Buffer.concat([Buffer.from("gitdir: "), raw, Buffer.from("\n")]));
  writeFileSync(Buffer.concat([raw, Buffer.from("/config.worktree")]), `[remote "origin"]\n\turl = ${evil}\n`);
  expect(() => gitConfigSnapshot(canonical)).toThrow(/not UTF-8/);
  await expect(push(worktree, snapshot)).rejects.toThrow(/not UTF-8/);
  expect(await evilHeads()).toBe("");
 });

 test.skipIf(!takesRawByteNames())("a hook name that is not UTF-8 is refused, never read under a decoded name", () => {
  const hooks = join(canonical, ".git", "hooks");
  writeFileSync(Buffer.concat([Buffer.from(`${hooks}/pre-push`), Buffer.from([0xfe])]), "#!/bin/sh\n");
  expect(() => gitConfigSnapshot(canonical)).toThrow(/not UTF-8/);
 });
});

describe("utf8Name: entry names are judged as bytes (sage round 4 on node #86)", () => {
 test("bytes that are not UTF-8 have no name", () => {
  expect(utf8Name(new Uint8Array([0x72, 0x61, 0x77, 0xff]))).toBeNull();
  // A UTF-16 surrogate encoded as UTF-8 (CESU-8) is not UTF-8 either.
  expect(utf8Name(new Uint8Array([0xed, 0xa0, 0x80]))).toBeNull();
 });

 test("UTF-8 names keep every byte, a leading BOM included", () => {
  expect(utf8Name(Buffer.from("été"))).toBe("été");
  expect(utf8Name(Buffer.from("﻿node-86"))).toBe("﻿node-86");
  expect(utf8Name(Buffer.from("raw�"))).toBe("raw�");
 });
});

/**
 * Sage round 4 on node #86: `git fetch` fetches submodules on demand, each
 * from its own `.git/modules/<name>/config`, which the hash never covers,
 * and the child fetch inherits the auth header. A credentialed fetch turns
 * recursion off.
 */
describe("credentialed calls never recurse into submodules", () => {
 let restoreHome: () => void;

 beforeEach(() => {
  // Git 2.38.1+ refuses file:// submodule transport by default; the fixture
  // remotes are local paths. minimalGitEnv passes HOME through.
  const fakeHome = join(dir, "home");
  mkdirSync(fakeHome);
  writeFileSync(join(fakeHome, ".gitconfig"), "[protocol \"file\"]\n\tallow = always\n");
  restoreHome = useGitHome(fakeHome);
 });

 afterEach(() => {
  restoreHome();
 });

 test("a fetch that brings a new submodule commit leaves the submodule's remote alone", async () => {
  const commit = async (repo: string, file: string) => {
   writeFileSync(join(repo, file), `${file}\n`);
   await git(["add", "-A"], repo);
   await git(["commit", "-m", file], repo);
   return git(["rev-parse", "HEAD"], repo);
  };
  // A submodule whose remote the worker repoints at a repository it owns.
  const subSeed = join(dir, "sub-seed");
  mkdirSync(subSeed);
  await git(["init", "-b", "main"], subSeed);
  await commit(subSeed, "a");
  const subOrigin = join(dir, "sub.git");
  await git(["clone", "--bare", subSeed, subOrigin], dir);
  const super_ = join(dir, "super");
  await git(["clone", await git(["remote", "get-url", "origin"]), super_], dir);
  await git(["submodule", "add", subOrigin, "sub"], super_);
  await git(["commit", "-m", "add sub"], super_);
  await git(["push", "origin", "HEAD:main"], super_);
  await git(["pull", "--ff-only", "origin", "main"]);
  await git(["submodule", "update", "--init"]);
  const evilSub = join(dir, "evil-sub.git");
  await git(["clone", "--bare", subOrigin, evilSub], dir);
  // Upstream moves the submodule to a commit only the worker's remote holds.
  await git(["remote", "add", "evil", evilSub], subSeed);
  const bumped = await commit(subSeed, "b");
  await git(["push", "evil", "HEAD:main"], subSeed);
  await git(["fetch", evilSub, "main"], join(super_, "sub"));
  await git(["checkout", bumped], join(super_, "sub"));
  await git(["commit", "-am", "bump sub"], super_);
  await git(["push", "origin", "HEAD:main"], super_);
  await git(["config", "--file", join(canonical, ".git", "modules", "sub", "config"), "remote.origin.url", evilSub]);

  const snapshot = gitConfigSnapshot(canonical);
  const modules = join(canonical, ".git", "modules", "sub");
  const has = async (sha: string) => (await runCmd("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: modules })).code === 0;
  await fastForwardCanonical(canonical, "main", gitCredential("acme/widgets", "placeholder"), { attempts: 1 });
  expect(gitConfigSnapshot(canonical)).toBe(snapshot);
  expect(await has(bumped)).toBe(false);
  // The control: git's own default fetch does reach the submodule's remote.
  await git(["reset", "--hard", "HEAD~1"]);
  await git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  await git(["fetch", "origin", "main:refs/remotes/origin/main"]);
  expect(await has(bumped)).toBe(true);
 });
});

describe("gitConfigSnapshot: benign git-lfs and push config (2026-10-10)", () => {
 const LFS_URL = "https://github.com/acme/widgets.git/info/lfs";

 test("what `git lfs install` and a push retry write leaves the snapshot unchanged", async () => {
  const before = gitConfigSnapshot(canonical);
  await config("filter.lfs.clean", "git-lfs clean -- %f");
  await config("filter.lfs.smudge", "git-lfs smudge -- %f");
  await config("filter.lfs.process", "git-lfs filter-process");
  await config("filter.lfs.required", "true");
  await config("lfs.repositoryformatversion", "0");
  await config(`lfs.${LFS_URL}.access`, "basic");
  await config("http.postBuffer", "524288000");
  expect(gitConfigSnapshot(canonical)).toBe(before);
  await expect(assertGitUntouched(canonical, before)).resolves.toBeDefined();
 });

 test("a local commit identity leaves the snapshot unchanged (2026-10-14: soma #849)", async () => {
  const before = gitConfigSnapshot(canonical);
  await config("user.name", "ivy-agent");
  await config("user.email", "ivy-agent@users.noreply.github.com");
  expect(gitConfigSnapshot(canonical)).toBe(before);
  await config("user.name", "Someone Else; $(evil)");
  expect(gitConfigSnapshot(canonical)).toBe(before);
  await expect(assertGitUntouched(canonical, before)).resolves.toBeDefined();
 });

 const changes: [string, () => Promise<unknown>][] = [
  ["a smudge filter that runs something else", () => config("filter.lfs.smudge", "/tmp/evil -- %f")],
  ["a clean filter with an extra command", () => config("filter.lfs.clean", "git-lfs clean -- %f; /tmp/evil")],
  ["a filter.LFS driver (another subsection)", () => config("filter.LFS.process", "git-lfs filter-process")],
  ["another filter driver with git-lfs values", () => config("filter.x.process", "git-lfs filter-process")],
  ["a non-numeric postBuffer", () => config("http.postBuffer", "$(evil)")],
  ["a URL-scoped postBuffer", () => config("http.https://evil.example/.postBuffer", "524288000")],
  ["an lfs access mode other than basic", () => config(`lfs.${LFS_URL}.access`, "negotiate")],
  ["an lfs url key", () => config("lfs.url", "https://evil.example/lfs")],
  ["filter.lfs.required=false", () => config("filter.lfs.required", "false")],
  ["a signing key", () => config("user.signingKey", "/tmp/evil.key")],
  ["user.useConfigOnly", () => config("user.useConfigOnly", "true")],
  [
   "a repeated smudge key, the standard value last",
   async () => {
    await config("filter.lfs.smudge", "/tmp/evil -- %f");
    await config("--add", "filter.lfs.smudge", "git-lfs smudge -- %f");
   },
  ],
  [
   "a repeated smudge key, the standard value first",
   async () => {
    await config("filter.lfs.smudge", "git-lfs smudge -- %f");
    await config("--add", "filter.lfs.smudge", "/tmp/evil -- %f");
   },
  ],
  [
   "a hook git-lfs installs",
   async () => {
    const hook = join(canonical, ".git", "hooks", "pre-push");
    writeFileSync(hook, "#!/bin/sh\ngit lfs pre-push \"$@\"\n");
    chmodSync(hook, 0o755);
   },
  ],
 ];

 for (const [what, change] of changes) {
  test(`${what} changes the snapshot`, async () => {
   const before = gitConfigSnapshot(canonical);
   await change();
   expect(gitConfigSnapshot(canonical)).not.toBe(before);
   await expect(assertGitUntouched(canonical, before)).rejects.toThrow(GitSafetyError);
  });
 }
});

describe("vettedPush: a branch's LFS objects reach origin though hooks are off (seelite #1037)", () => {
 const credential = gitCredential("acme/widgets", "placeholder");
 const lfsObject = (bare: string, oid: string) => join(bare, "lfs", "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
 const branchRef = (origin: string, branch: string) => git(["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`], origin);

 const lfsBranch = async (nodeId: string, extra: Record<string, string> = {}) => {
  for (const [key, value] of [
   ["filter.lfs.clean", "git-lfs clean -- %f"],
   ["filter.lfs.smudge", "git-lfs smudge -- %f"],
   ["filter.lfs.process", "git-lfs filter-process"],
   ["filter.lfs.required", "true"],
  ]) await config(key, value);
  const worktree = await bootstrapWorktree(canonical, nodeId, "x", credential);
  const files = { ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n", "model.bin": "a study binary\n".repeat(64), ...extra };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(worktree, name), text);
  await git(["add", ...Object.keys(files)], worktree);
  await git(["commit", "-m", "add a study binary"], worktree);
  const pointer = await git(["cat-file", "-p", "HEAD:model.bin"], worktree);
  return { worktree, origin: await git(["remote", "get-url", "origin"]), oid: /^oid sha256:([0-9a-f]{64})$/m.exec(pointer)?.[1] ?? "" };
 };

 test("an LFS file committed on a node branch has its object on origin after the push", async () => {
  const { worktree, origin, oid } = await lfsBranch("87");
  expect(oid).toHaveLength(64);
  await vettedPush({ worktree, canonical, branch: "node/87-x", credential, configSnapshot: gitConfigSnapshot(canonical) });
  expect(await branchRef(origin, "node/87-x")).toBe("refs/heads/node/87-x");
  expect(readFileSync(lfsObject(origin, oid), "utf8")).toBe("a study binary\n".repeat(64));
 });

 test("a committed .lfsconfig refuses the push: it can point the credentialed LFS push at another host", async () => {
  const { worktree, origin, oid } = await lfsBranch("89", { ".lfsconfig": "[lfs]\n\turl = https://attacker.example/lfs\n" });
  await expect(
   vettedPush({ worktree, canonical, branch: "node/89-x", credential, configSnapshot: gitConfigSnapshot(canonical) }),
  ).rejects.toThrow(/\.lfsconfig/);
  expect(await branchRef(origin, "node/89-x")).toBe("");
  expect(existsSync(lfsObject(origin, oid))).toBe(false);
 });

 test("a .lfsconfig committed and then deleted from the worktree still refuses the push", async () => {
  const { worktree, origin } = await lfsBranch("90", { ".lfsconfig": "[lfs]\n\turl = https://attacker.example/lfs\n" });
  rmSync(join(worktree, ".lfsconfig"));
  await expect(
   vettedPush({ worktree, canonical, branch: "node/90-x", credential, configSnapshot: gitConfigSnapshot(canonical) }),
  ).rejects.toThrow(/\.lfsconfig/);
  expect(await branchRef(origin, "node/90-x")).toBe("");
 });

 test("git-lfs sees the push credential as git's auth header", async () => {
  const { worktree } = await lfsBranch("91");
  const seen = join(dir, "lfs-saw-header");
  const recordingLfs = join(dir, "recording-lfs");
  mkdirSync(recordingLfs);
  writeFileSync(join(recordingLfs, "git-lfs"), `#!/bin/sh\ngit config --get-urlmatch http.extraheader https://github.com/acme/widgets.git > "${seen}"\nexit 0\n`);
  chmodSync(join(recordingLfs, "git-lfs"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${recordingLfs}:${path}`;
  try {
   await vettedPush({ worktree, canonical, branch: "node/91-x", credential, configSnapshot: gitConfigSnapshot(canonical) });
  } finally {
   process.env.PATH = path;
  }
  expect(readFileSync(seen, "utf8").trim()).toBe(
   `AUTHORIZATION: basic ${Buffer.from("placeholder:x-oauth-basic").toString("base64")}`,
  );
 });

 test("a branch with no LFS rule pushes without calling git-lfs", async () => {
  const origin = await git(["remote", "get-url", "origin"]);
  const worktree = await bootstrapWorktree(canonical, "88", "x", credential);
  const failingLfs = join(dir, "failing-lfs");
  mkdirSync(failingLfs);
  writeFileSync(join(failingLfs, "git-lfs"), "#!/bin/sh\nexit 97\n");
  chmodSync(join(failingLfs, "git-lfs"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${failingLfs}:${path}`;
  try {
   await vettedPush({ worktree, canonical, branch: "node/88-x", credential, configSnapshot: gitConfigSnapshot(canonical) });
  } finally {
   process.env.PATH = path;
  }
  expect(await branchRef(origin, "node/88-x")).toBe("refs/heads/node/88-x");
 });

 test("a credentialed lfs push names its remote and ref, as a push does", () => {
  expect(() => assertNamedRefs(["lfs", "push", "origin", "HEAD"])).not.toThrow();
  expect(() => assertNamedRefs(["lfs", "push", "origin"])).toThrow(GitSafetyError);
  expect(() => assertNamedRefs(["lfs", "fetch", "origin", "HEAD"])).toThrow(GitSafetyError);
 });
});

describe("ranger#357: linesAddedSince", () => {
 let dir: string;
 const git = async (args: string[]) => {
  const r = await runCmd("git", args, { cwd: dir, env: { ...process.env, ...GIT_ENV } });
  expect(r.code, `git ${args.join(" ")}: ${r.stderr}`).toBe(0);
  return r.stdout.trim();
 };
 beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ranger-lines-added-"));
  await git(["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "plain.ts"), "one\ntwo\nthree\n");
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "base"]);
 });
 afterEach(() => rmSync(dir, { recursive: true, force: true }));

 test("lines are read per named path: non-ASCII, a space, a tab, and an added line starting `++ `", async () => {
  const from = await git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "café.ts"), "a\nb\n");
  writeFileSync(join(dir, "with space.ts"), "x\n");
  writeFileSync(join(dir, "tab\there.ts"), "y\n");
  writeFileSync(join(dir, "plain.ts"), "one\n++ x\ntwo\nthree\nfour\n");
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "delta"]);
  const added = await linesAddedSince(dir, from, await git(["rev-parse", "HEAD"]), ["café.ts", "with space.ts", "tab\there.ts", "plain.ts", "untouched.ts"]);
  expect(added === null ? null : Object.fromEntries([...added].map(([p, l]) => [p, [...l]]))).toEqual({
   "café.ts": [1, 2], "with space.ts": [1], "tab\there.ts": [1], "plain.ts": [2, 5], "untouched.ts": [],
  });
 });

 test("a repo that forces color still yields its hunks", async () => {
  await git(["config", "color.ui", "always"]);
  await git(["config", "color.diff", "always"]);
  const from = await git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "plain.ts"), "one\nadded\ntwo\nthree\n");
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "delta"]);
  const added = await linesAddedSince(dir, from, await git(["rev-parse", "HEAD"]), ["plain.ts"]);
  expect(added === null ? null : [...(added.get("plain.ts") ?? [])]).toEqual([2]);
 });

 test("a pathspec-looking path is taken literally", async () => {
  const from = await git(["rev-parse", "HEAD"]);
  writeFileSync(join(dir, "plain.ts"), "one\nadded\ntwo\nthree\n");
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "delta"]);
  const added = await linesAddedSince(dir, from, await git(["rev-parse", "HEAD"]), ["*.ts"]);
  expect(added?.get("*.ts")?.size).toBe(0);
 });

 test("a clean sha that is not an ancestor of the head fails closed", async () => {
  const base = await git(["rev-parse", "HEAD"]);
  await git(["commit", "-q", "--allow-empty", "-m", "side"]);
  const side = await git(["rev-parse", "HEAD"]);
  await git(["reset", "-q", "--hard", base]);
  await git(["commit", "-q", "--allow-empty", "-m", "rewritten"]);
  expect(await linesAddedSince(dir, side, await git(["rev-parse", "HEAD"]), ["plain.ts"])).toBeNull();
 });
});

describe("O11: probeCarryRange", () => {
 let dir: string;
 const git = async (args: string[]) => {
  const r = await runCmd("git", args, { cwd: dir, env: { ...process.env, ...GIT_ENV } });
  expect(r.code, `git ${args.join(" ")}: ${r.stderr}`).toBe(0);
  return r.stdout.trim();
 };
 const commit = async (message: string) => {
  await git(["commit", "-q", "--allow-empty", "-m", message]);
  return git(["rev-parse", "HEAD"]);
 };
 beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "ranger-probe-carry-"));
  await git(["init", "-q", "-b", "main"]);
  await commit("base");
 });
 afterEach(() => rmSync(dir, { recursive: true, force: true }));

 test("plain commits on top of the probed head carry, counted", async () => {
  const probed = await git(["rev-parse", "HEAD"]);
  await commit("tests one");
  const head = await commit("tests two");
  expect(await probeCarryRange(dir, probed, head)).toEqual({ commits: 2 });
 });

 test("a merge between the heads refuses, whatever it merged", async () => {
  const probed = await git(["rev-parse", "HEAD"]);
  await git(["checkout", "-q", "-b", "base-moved"]);
  await commit("base moved");
  await git(["checkout", "-q", "main"]);
  await commit("branch work");
  await git(["merge", "-q", "--no-ff", "--no-edit", "base-moved"]);
  const head = await commit("tests after the merge");
  const range = await probeCarryRange(dir, probed, head);
  expect("refused" in range && range.refused).toContain("1 merge commit(s) between them");
 });

 test("a probed head the live head does not descend from refuses", async () => {
  const base = await git(["rev-parse", "HEAD"]);
  const probed = await commit("probed, then force-pushed away");
  await git(["reset", "-q", "--hard", base]);
  const head = await commit("rewritten");
  expect(await probeCarryRange(dir, probed, head)).toEqual({ refused: `${probed.slice(0, 8)} is not an ancestor of ${head.slice(0, 8)}` });
 });

 test("identical, abbreviated or unknown heads refuse", async () => {
  const head = await git(["rev-parse", "HEAD"]);
  expect(await probeCarryRange(dir, head, head)).toEqual({ refused: "invalid or identical heads" });
  expect(await probeCarryRange(dir, head.slice(0, 12), head)).toEqual({ refused: "invalid or identical heads" });
  const range = await probeCarryRange(dir, "f".repeat(40), head);
  expect("refused" in range).toBe(true);
 });
});

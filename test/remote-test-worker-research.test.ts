import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertResearchReturn } from "../src/remote-test/worker-research.ts";

const roots: string[] = [];
afterEach(() => {
 for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
 const worktree = mkdtempSync(join(tmpdir(), "ranger-research-"));
 roots.push(worktree);
 const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Research", "-c", "user.email=research@example.org", ...args], {
  cwd: worktree, encoding: "utf8", env: { PATH: process.env.PATH, HOME: worktree, GIT_CONFIG_NOSYSTEM: "1" },
 }).trim();
 const write = (path: string, text = "Evidence") => writeFileSync(join(worktree, path), text);
 const commit = () => {
  git("add", "-A");
  git("commit", "--allow-empty", "-qm", "research");
  return git("rev-parse", "HEAD");
 };
 git("init", "-q", "-b", "main");
 write("base.txt");
 const base = commit();
 const check = (tip: string, deadline = Date.now() + 30_000) => assertResearchReturn(worktree, base, tip, deadline);
 return { worktree, git, write, commit, base, check };
}

test("accepts a linear series of regular findings commits without touching the checkout", async () => {
 const f = fixture();
 f.write("findings.md");
 const first = f.commit();
 f.write("findings.md", "Verified evidence");
 const last = f.commit();
 f.git("checkout", "--detach", "-q", f.base);
 await f.check(first);
 await f.check(last, Infinity);
 expect(f.git("rev-parse", "HEAD")).toBe(f.base);
 expect(f.git("status", "--porcelain")).toBe("");
});

test("rejects a temporary unrelated change even when the net diff touches only findings", async () => {
 const f = fixture();
 f.write("findings.md");
 f.write("base.txt", "changed");
 f.commit();
 f.write("base.txt");
 const last = f.commit();
 expect(f.git("diff", "--name-only", f.base, last)).toBe("findings.md");
 await expect(f.check(last)).rejects.toThrow();
});

test("rejects a second path, a nested report, and a newline in a path", async () => {
 for (const path of ["workflow.yml", "nested/findings.md", "findings.md\n"]) {
  const f = fixture();
  mkdirSync(join(f.worktree, "nested"));
  if (path === "workflow.yml") f.write("findings.md");
  f.write(path);
  await expect(f.check(f.commit())).rejects.toThrow();
 }
});

test("rejects a symlink even when a later commit replaces it with a regular file", async () => {
 const f = fixture();
 const path = join(f.worktree, "findings.md");
 symlinkSync("base.txt", path);
 await expect(f.check(f.commit())).rejects.toThrow();
 rmSync(path);
 f.write("findings.md");
 await expect(f.check(f.commit())).rejects.toThrow();
});

test("refuses deletion, an empty commit, and a range with no new commits", async () => {
 const f = fixture();
 await expect(f.check(f.base)).rejects.toThrow();
 await expect(f.check(f.commit())).rejects.toThrow();
 const other = fixture();
 other.write("findings.md");
 other.commit();
 rmSync(join(other.worktree, "findings.md"));
 await expect(other.check(other.commit())).rejects.toThrow();
});

test("a findings-only merge cannot introduce additional history", async () => {
 const f = fixture();
 f.write("findings.md", "left");
 const left = f.commit();
 f.git("checkout", "--detach", "-q", f.base);
 f.write("findings.md", "right");
 const right = f.commit();
 const merge = f.git("commit-tree", "HEAD^{tree}", "-p", left, "-p", right, "-m", "merge");
 await expect(f.check(merge)).rejects.toThrow();
});

test("a local replacement cannot conceal a change to a different path", async () => {
 const f = fixture();
 f.write("findings.md");
 const allowed = f.commit();
 f.write("base.txt", "changed");
 const refused = f.commit();
 f.git("replace", refused, allowed);
 await expect(f.check(refused)).rejects.toThrow();
});

test("refuses unpinned revisions, unknown objects and expired deadlines", async () => {
 const f = fixture();
 f.write("findings.md");
 const tip = f.commit();
 await expect(f.check("HEAD")).rejects.toThrow();
 await expect(f.check("f".repeat(40))).rejects.toThrow();
 await expect(f.check(tip, Date.now() - 1)).rejects.toThrow("deadline");
});

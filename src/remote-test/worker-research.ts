import { safeGit } from "../git-ops.ts";

const commitId = /^[0-9a-f]{40}$/;
const regularFileChange = /^\n:(?:000000|100644|100755) (?:100644|100755) [0-9a-f]{40} [0-9a-f]{40} [AM]$/;

export async function assertResearchReturn(worktree: string, recordedBase: string, tip: string, deadline: number): Promise<void> {
 if (!commitId.test(recordedBase) || !commitId.test(tip) || recordedBase === tip) {
  throw Error("Research return requires a new commit above the recorded base");
 }
 const timeoutMs = Math.min(120_000, deadline - Date.now());
 if (!(timeoutMs > 0)) throw Error("Research verification deadline expired");
 const history = await safeGit([
  "--no-replace-objects", "log", "--no-notes", "--no-decorate", "--no-show-signature",
  "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none",
  "--format=%H%x00%P", "--raw", "--no-abbrev", "-z", `${recordedBase}..${tip}`, "--",
 ], { cwd: worktree, timeoutMs, processGroup: true });
 if (history.timedOut || Date.now() >= deadline) throw Error("Research verification deadline expired");
 if (history.code !== 0) throw Error("Cannot inspect research return history");
 const fields = history.stdout.split("\0");
 if (fields.pop() !== "") throw Error("Incomplete research return history");
 let expected = tip;
 for (let i = 0; i < fields.length; i += 4) {
  const [commit, parent, change, path] = fields.slice(i, i + 4);
  if (commit !== expected || !commitId.test(parent) || !regularFileChange.test(change) || path !== "findings.md") {
   throw Error("Each research commit must have one parent and change only the regular file findings.md");
  }
  expected = parent;
 }
 if (expected !== recordedBase) throw Error("Research return does not descend from the recorded base");
 if (Date.now() >= deadline) throw Error("Research verification deadline expired");
}

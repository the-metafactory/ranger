import type { RunResult } from "../exec.ts";
import { safeGit } from "../git-ops.ts";

const GIT_TIMEOUT_MS = 120_000;

export class WorkerDeadline extends Error {}

export async function workerGit(worktree: string, args: string[], deadline = Infinity, guardFd?: number): Promise<RunResult> {
 const timeoutMs = Math.min(GIT_TIMEOUT_MS, deadline - Date.now());
 if (timeoutMs <= 0) throw new WorkerDeadline("worker deadline expired");
 const result = await safeGit(["--no-replace-objects", ...args], { cwd: worktree, timeoutMs, guardFd, processGroup: Number.isFinite(deadline) });
 if (!result.timedOut) return result;
 const stderr = deadline <= Date.now() ? "worker deadline expired during Git" : "Git command timed out";
 return { ...result, code: -1, stderr };
}

import { hasCommit, headSha, isAncestor } from "./git-ops.ts";
import type { Journal, WorkerRow } from "./journal.ts";
import { parkReason } from "./park-reason.ts";

export async function recordedRebaseFrom(opts: {
 worktree: string;
 here: string;
 prHead: string;
 rebases: ReturnType<Journal["listRebases"]>;
}): Promise<string | null> {
 for (const rebase of opts.rebases) {
  if (rebase.to !== opts.prHead) continue;
  if (await hasCommit(opts.worktree, rebase.from) && await isAncestor(opts.worktree, rebase.from, opts.here)) return rebase.from;
 }
 return null;
}

export async function unchangedHeadPark(row: WorkerRow, prHead: string, journal: Journal): Promise<boolean> {
 if (row.status !== "parked" || row.worktree === null) return false;
 const parked = parkReason(row);
 if (parked.kind !== "head-mismatch" || !prHead.startsWith(parked.prHead)) return false;
 const here = await headSha(row.worktree);
 if (!here.startsWith(parked.here)) return false;
 if (parked.how === "conflict") return true;
 return await recordedRebaseFrom({ worktree: row.worktree, here, prHead, rebases: journal.listRebases(row.repo, row.nodeId) }) === null;
}

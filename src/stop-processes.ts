import { runCmd, signalProcess } from "./exec.ts";
import type { Journal, WorkerRow } from "./journal.ts";
import type { ProcessIdentity } from "./store/schema.ts";
import { descendantsOf, parseProcessRow } from "./process-tree.ts";

export type ProcessStop = "none" | "gone" | "terminated" | "killed" | "foreign" | "alive" | "unverified";
export interface StopProcess extends ProcessIdentity { ppid: number; pgid: number; command: string }

export interface StopPorts {
 snapshot(): Promise<StopProcess[] | { error: string }>;
 signal(pid: number, signal: NodeJS.Signals): boolean;
 sleep(ms: number): Promise<void>;
}

export const realStopPorts: StopPorts = {
 snapshot: async () => {
  try {
   const result = await runCmd("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,stat=,lstart=,command="], {
    timeoutMs: 10_000, env: { ...process.env, LC_ALL: "C" },
   });
   if (result.code !== 0 || !result.stdout.trim()) return { error: "ps returned no usable process table" };
   const rows: StopProcess[] = [];
   for (const line of result.stdout.trimEnd().split("\n")) {
    const row = parseProcessRow(line);
    const match = row && /^(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d{4})\s*(.*)$/.exec(row.rest);
    if (!row || !match) return { error: "ps returned an unreadable process row" };
    if (!row.stat.startsWith("Z") && row.pid > 1) {
     rows.push({ pid: row.pid, ppid: row.ppid, pgid: row.pgid, started: match[1], command: match[2] });
    }
   }
   return rows;
  } catch (error) { return { error: String(error) }; }
 },
 signal: signalProcess,
 sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function isRunNodeCommand(command: string, nodeId: string, key: string): boolean {
 return new RegExp(`(^|\\s)run-node ${escapeRegExp(nodeId)} --map ${escapeRegExp(key)}(\\s|$)`).test(command);
}

function findTargets(rows: StopProcess[], row: WorkerRow, key: string, known: Map<number, string>, worktree: RegExp | null) {
 const current = (p: StopProcess) => !known.has(p.pid) || known.get(p.pid) === p.started;
 const candidates = rows.filter(current);
 const sup = candidates.find(p => p.pid === row.pid);
 const reusedGroup = rows.some(p => p.pid === row.workerPgid && !current(p));
 const group = reusedGroup ? [] : candidates.filter(p => p.pgid === row.workerPgid && p.pgid > 1);
 const roots = new Set(candidates.filter(p => known.get(p.pid) === p.started).map(p => p.pid));
 if (sup && isRunNodeCommand(sup.command, row.nodeId, key)) roots.add(sup.pid);
 const workerTree = descendantsOf(candidates, new Set(group.map(p => p.pid)));
 for (const p of workerTree) if (worktree?.test(p.command)) roots.add(p.pid);
 const verified = descendantsOf(candidates, roots);
 if (group.some(p => verified.has(p))) {
  for (const p of group) roots.add(p.pid);
 }
 const live = [...descendantsOf(candidates, roots)];
 return { live, sup, group };
}

function standing(previous: ProcessStop, present: boolean, identified: boolean, settled: ProcessStop): ProcessStop {
 if (present) return identified ? "alive" : "foreign";
 return previous === "alive" ? settled : previous === "foreign" || previous === "unverified" ? "gone" : previous;
}

interface StopOptions {
 row: WorkerRow;
 key: string;
 ports: StopPorts;
 timing: { graceMs: number; killGraceMs: number; pollMs: number };
 targets: ReturnType<Journal["stopTargets"]>;
 owned: () => void;
}

function persistNewTargets(live: StopProcess[], known: Map<number, string>, targets: StopOptions["targets"]) {
 if (live.every(p => known.has(p.pid))) return;
 for (const p of live) known.set(p.pid, p.started);
 targets.save([...known].map(([pid, started]) => ({ pid, started })));
}

function signalLive(live: StopProcess[], sent: Map<number, NodeJS.Signals>, signal: NodeJS.Signals, ports: StopPorts) {
 for (const p of live) {
  if (sent.get(p.pid) === signal) continue;
  ports.signal(p.pid, signal);
  sent.set(p.pid, signal);
 }
}

export async function terminateProcesses({ row, key, ports, timing, targets, owned }: StopOptions) {
 const saved = targets.read();
 if (row.pid === null && row.workerPgid === null && !saved.length) {
  return { supervisor: "gone" as const, workerGroup: "gone" as const, remaining: [], error: null };
 }
 const known = new Map(saved.map(p => [p.pid, p.started]));
 const sent = new Map<number, NodeJS.Signals>();
 let supervisor: ProcessStop = "gone";
 let workerGroup: ProcessStop = "gone";
 let signal: NodeJS.Signals = "SIGTERM";
 let deadline = Date.now() + timing.graceMs;
 const worktree = row.worktree ? new RegExp(`(?:^|[\\s="'])${escapeRegExp(row.worktree)}(?=$|[\\s/"'])`) : null;
 for (;;) {
  const start = Date.now();
  const rows = await ports.snapshot();
  owned();
  if ("error" in rows) return { supervisor: "unverified" as const, workerGroup: "unverified" as const, remaining: [...known.keys()], error: rows.error };
  const { live, sup, group } = findTargets(rows, row, key, known, worktree);
  const ids = new Set(live.map(p => p.pid));
  const settled = signal === "SIGTERM" ? "terminated" : "killed";
  supervisor = standing(supervisor, !!sup, !!sup && ids.has(sup.pid), settled);
  if (supervisor === "foreign" && !sup?.command.trim()) supervisor = "unverified";
  workerGroup = standing(workerGroup, group.length > 0, group.every(p => ids.has(p.pid)), settled);
  persistNewTargets(live, known, targets);
  const result = { supervisor, workerGroup, remaining: [...ids], error: null };
  if (!live.length) return result;
  if (Date.now() >= deadline && sent.size > 0) {
   if (signal === "SIGKILL") return result;
   signal = "SIGKILL";
   deadline = Date.now() + timing.killGraceMs;
  }
  signalLive(live, sent, signal, ports);
  await ports.sleep(Math.min(Math.max(0, deadline - Date.now()), Math.max(timing.pollMs, Date.now() - start)));
 }
}

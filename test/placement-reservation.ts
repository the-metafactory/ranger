import { openWorkerDatabase } from "../src/remote-test/worker-ledger.ts";
import { acquireCapacity } from "../src/remote-test/capacity.ts";

export interface Report { id: string; directory: string; freshUntil: number; manual?: boolean }
interface Request { attempt: string; target: string; prefer?: string; exclude?: string[] }
const refused = (...reasons: string[]) => ({ kind: "refused" as const, reasons });

interface Options { now?: () => number; expires?: number; acquire?: typeof acquireCapacity }
export async function place(root: string, reports: Report[], request: Request, options: Options = {}) {
 const { now = () => 0, expires = 60, acquire = acquireCapacity } = options;
 const db = await openWorkerDatabase(root, "worker-submissions.sqlite");
 try {
  db.run("CREATE TABLE IF NOT EXISTS assignment (attempt TEXT PRIMARY KEY, intent TEXT NOT NULL, executor TEXT NOT NULL) STRICT");
  const { attempt, target, prefer, exclude } = request;
  const excluded = new Set(exclude);
  const intent = JSON.stringify([target, prefer, [...excluded].sort(), expires]);
  const ineligible = ({ id, manual, freshUntil }: Report, at: number) => {
   if (excluded.has(id)) return "excluded";
   if (manual && target === "auto") return "manual";
   if (at >= freshUntil) return "stale";
   return null;
  };
  const lookup = () => {
   const row = db.query<{ intent: string; executor: string }, [string]>("SELECT intent, executor FROM assignment WHERE attempt=?").get(attempt);
   if (!row) return null;
   return row.intent === intent ? { kind: "lookup" as const, id: row.executor } : refused("identity conflict");
  };
  const reject = (...reasons: string[]) => lookup() ?? refused(...reasons);
  const bindSlot = async (slot: NonNullable<Awaited<ReturnType<typeof acquireCapacity>>>, id: string, freshUntil: number) => {
   let won = false;
   let acquiredAt: number;
   try {
    acquiredAt = now();
    if (acquiredAt < Math.min(expires, freshUntil)) {
     won = db.query("INSERT INTO assignment VALUES (?, ?, ?) ON CONFLICT(attempt) DO NOTHING").run(attempt, intent, id).changes === 1;
    }
   } finally {
    if (!won) await slot.release();
   }
   if (won) return { kind: "reserved" as const, id, release: slot.release };
   if (acquiredAt >= expires) return reject("expired");
   if (acquiredAt < freshUntil) return reject("assignment unknown");
   return null;
  };
  const prior = lookup();
  if (prior) return prior;
  const candidates = reports.filter(r => target === "auto" || target === r.id)
   .sort((a, b) => Number(b.id === prefer) - Number(a.id === prefer) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (!candidates.length) return reject("no eligible target");
  const reasons: string[] = [];
  for (const candidate of candidates) {
   const observedAt = now();
   if (observedAt >= expires) return reject("expired");
   const reason = ineligible(candidate, observedAt);
   const { id, freshUntil, directory } = candidate;
   if (reason) {
    reasons.push(id + ": " + reason);
    continue;
   }
   const slot = await acquire(directory);
   if (slot) {
    const result = await bindSlot(slot, id, freshUntil);
    if (result) return result;
   }
   reasons.push(id + (slot ? ": stale" : ": busy"));
   const bound = lookup();
   if (bound) return bound;
  }
  return reject(...reasons);
 } finally { db.close(); }
}

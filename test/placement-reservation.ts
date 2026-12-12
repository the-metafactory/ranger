import { openWorkerDatabase } from "../src/remote-test/worker-ledger.ts";
import { acquireCapacity } from "../src/remote-test/capacity.ts";

export interface Report { id: string; directory: string; freshUntil: number; manual?: boolean }
interface Request { attempt: string; target: string; prefer?: string; exclude?: string[] }
const refused = (...reasons: string[]) => ({ kind: "refused" as const, reasons });

export async function place(root: string, reports: Report[], request: Request, now = () => 0, expires = 60, acquire = acquireCapacity) {
 const db = await openWorkerDatabase(root, "worker-submissions.sqlite");
 try {
  db.run("CREATE TABLE IF NOT EXISTS assignment (attempt TEXT PRIMARY KEY, intent TEXT NOT NULL, executor TEXT NOT NULL) STRICT");
  const { attempt, target, prefer, exclude } = request;
  const intent = JSON.stringify([target, prefer, exclude, expires]);
  const lookup = () => {
   const row = db.query<{ intent: string; executor: string }, [string]>("SELECT intent, executor FROM assignment WHERE attempt=?").get(attempt);
   if (!row) return null;
   return row.intent === intent ? { kind: "lookup" as const, id: row.executor } : refused("identity conflict");
  };
  const prior = lookup();
  if (prior) return prior;
  const observedAt = now();
  if (observedAt >= expires) return refused("expired");
  const candidates = reports.filter(r => target === "auto" || target === r.id)
   .sort((a, b) => Number(b.id === prefer) - Number(a.id === prefer) || a.id.localeCompare(b.id));
  if (!candidates.length) return refused("no eligible target");
  const reasons: string[] = [];
  for (const { id, freshUntil, manual, directory } of candidates) {
   if (exclude?.includes(id)) reasons.push(id + ": excluded");
   else if (manual && target === "auto") reasons.push(id + ": manual");
   else if (observedAt >= freshUntil) reasons.push(id + ": stale");
   else {
    const slot = await acquire(directory);
    if (slot) {
     const acquiredAt = now();
     if (acquiredAt >= Math.min(expires, freshUntil)) {
      await slot.release();
      if (acquiredAt >= expires) return refused("expired");
      reasons.push(id + ": stale");
      continue;
     }
     const won = db.query("INSERT INTO assignment VALUES (?, ?, ?) ON CONFLICT(attempt) DO NOTHING").run(attempt, intent, id).changes;
     if (won) return { kind: "reserved" as const, id, release: slot.release };
     await slot.release();
     return lookup() ?? refused("assignment unknown");
    }
    const bound = lookup();
    if (bound) return bound;
    reasons.push(id + ": busy");
   }
  }
  return lookup() ?? refused(...reasons);
 } finally { db.close(); }
}

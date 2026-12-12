import { openWorkerDatabase, workerRequestDigest } from "../src/remote-test/worker-ledger.ts";
import type { WorkerRequest } from "../src/remote-test/worker-request.ts";

export async function seedLegacyPending(root: string, request: WorkerRequest) {
 const db = await openWorkerDatabase(root, "worker-submissions.sqlite");
 try {
  db.run("CREATE TABLE pending (scope TEXT PRIMARY KEY, job TEXT NOT NULL, digest TEXT NOT NULL) STRICT");
  db.query("INSERT INTO pending VALUES (?,?,?)").run(request.scopeId, request.jobId, workerRequestDigest(request));
 } finally { db.close(); }
}

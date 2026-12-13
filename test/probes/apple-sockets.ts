import { mkdir, rmdir } from "node:fs/promises";

export async function withProbeSockets<T>(directory: string, run: () => Promise<T>) {
 await mkdir(directory, { mode: 0o700 });
 const [result] = await Promise.allSettled([Promise.resolve().then(run)]);
 try { await rmdir(directory); }
 catch (cause) {
  const errors = result.status === "rejected" ? [result.reason, cause] : [cause];
  throw new AggregateError(errors, "Apple socket cleanup uncertain, reconcile " + directory, { cause });
 }
 if (result.status === "rejected") throw result.reason;
 return result.value;
}

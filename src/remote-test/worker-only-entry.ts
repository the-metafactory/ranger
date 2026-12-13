import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { isOperatorPrivate, isPrivateDirectory } from "./baseline.ts";
import { SshEndpointSchema } from "./ssh-protocol.ts";
import { type ReceiverMode, workerStdio } from "./worker-receiver.ts";

export async function workerOnlyEntry(mode: Exclude<ReceiverMode, "standard">, configFrom: (args: string[]) => string) {
 try {
  const path = SshEndpointSchema.shape.remoteConfig.parse(configFrom(process.argv.slice(2)));
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || !isOperatorPrivate(info) ||
      await realpath(path) !== path || !await isPrivateDirectory(dirname(path))) {
   throw Error("Unsafe worker configuration");
  }
  await workerStdio(path, mode);
 } catch {
  process.stderr.write("Worker request refused.\n");
  process.exitCode = 1;
 }
}

import { lstat, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isOperatorPrivate, isPrivateDirectory } from "./baseline.ts";
import { sshRemoteCommand } from "./ssh-client.ts";
import { SshEndpointSchema } from "./ssh-protocol.ts";
import { workerStdio } from "./worker-receiver.ts";

async function main(args: string[]) {
 const [configFlag, remoteConfig, cliFlag, remoteCli] = args;
 if (args.length !== 4 || configFlag !== "--config" || cliFlag !== "--cli") throw Error("Invalid worker pins");
 const pins = SshEndpointSchema.pick({ remoteConfig: true, remoteCli: true }).parse({ remoteConfig, remoteCli });
 if (resolve(remoteCli) !== remoteCli || process.env.SSH_ORIGINAL_COMMAND !== sshRemoteCommand(pins, "worker-stdio")) {
  throw Error("Unexpected SSH command");
 }
 const info = await lstat(remoteConfig);
 if (!info.isFile() || info.nlink !== 1 || !isOperatorPrivate(info) ||
     await realpath(remoteConfig) !== remoteConfig || !await isPrivateDirectory(dirname(remoteConfig))) {
  throw Error("Unsafe worker configuration");
 }
 await workerStdio(remoteConfig, "worker-only");
}

try {
 await main(process.argv.slice(2));
} catch {
 process.stderr.write("Worker request refused.\n");
 process.exitCode = 1;
}

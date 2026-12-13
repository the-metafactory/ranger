import { resolve } from "node:path";
import { sshRemoteCommand } from "./ssh-client.ts";
import { SshEndpointSchema } from "./ssh-protocol.ts";
import { workerOnlyEntry } from "./worker-only-entry.ts";

await workerOnlyEntry("worker-only", args => {
 const [configFlag, remoteConfig, cliFlag, remoteCli] = args;
 if (args.length !== 4 || configFlag !== "--config" || cliFlag !== "--cli") throw Error("Invalid worker pins");
 const pins = SshEndpointSchema.pick({ remoteConfig: true, remoteCli: true }).parse({ remoteConfig, remoteCli });
 if (resolve(remoteCli) !== remoteCli || process.env.SSH_ORIGINAL_COMMAND !== sshRemoteCommand(pins, "worker-stdio")) {
  throw Error("Unexpected SSH command");
 }
 return remoteConfig;
});

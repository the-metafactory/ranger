import { createPrivateKey } from "node:crypto";
import { readPrivateSecret } from "./remote-test/private-io.ts";

export async function readGitHubAppKey(path: string): Promise<string> {
 const pem = await readPrivateSecret(path);
 createPrivateKey(pem);
 return pem;
}

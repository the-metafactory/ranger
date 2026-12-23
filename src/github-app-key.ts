import { createPrivateKey } from "node:crypto";
import { readPrivateSecret } from "./remote-test/private-io.ts";

export async function readGitHubAppKey(path: string): Promise<string> {
 const pem = await readPrivateSecret(path, "GitHub App key file");
 createPrivateKey(pem);
 return pem;
}

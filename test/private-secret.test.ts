import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmod, link, mkdtemp, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readGitHubAppKey } from "../src/github-app-key.ts";
import { connectBusWorker, runBusWorkerCommand } from "../src/remote-test/bus-worker.ts";
import { readNatsCredentials } from "../src/remote-test/nats-credentials.ts";
import { readPrivateJson, readPrivateSecretJson } from "../src/remote-test/private-io.ts";
import { accountCreds } from "./remote-test-nats-credentials.ts";

const account = `A${"C".repeat(55)}`;
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" });
const signer = { version: 1, issuer: "did:mf:fixture", seed: Buffer.alloc(32, 1).toString("base64") };

let root: string;
let path: string;
beforeEach(async () => {
 root = await realpath(await mkdtemp(join(tmpdir(), "ranger-private-secret-")));
 path = join(root, "file");
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const failure = async (run: Promise<unknown>): Promise<Error> => {
 const error = await run.then(() => undefined, (e: unknown) => e);
 expect(error).toBeInstanceOf(Error);
 return error as Error;
};

const readSigner = (file: string) => readPrivateSecretJson(file, "Signer file");

describe.each<[string, string, (path: string) => Promise<unknown>]>([
 ["NATS credentials file", accountCreds(account), readNatsCredentials],
 ["Signer file", JSON.stringify(signer), readSigner],
 ["GitHub App key file", pem, readGitHubAppKey],
])("%s", (name, content, read) => {
 beforeEach(async () => { await writeFile(path, content, { mode: 0o600 }); });

 test.each([0o600, 0o400])("loads at mode %o", async (mode) => {
  await chmod(path, mode);
  expect(await read(path)).toBeTruthy();
 });

 test.each([0o640, 0o604, 0o644, 0o610, 0o601])("is refused at mode %o, naming the file and the rule but not the content", async (mode) => {
  await chmod(path, mode);
  const error = await failure(read(path));
  expect(error.message).toStartWith(`${name} must be`);
  expect(error.message).toContain("without group/world access");
  expect(String(error.stack)).not.toContain(content.slice(0, 40));
 });

 test("is refused with a second hard link", async () => {
  await link(path, join(root, "copy"));
  expect((await failure(read(path))).message).toContain("one link");
 });

 test("is refused when larger than a secret can be", async () => {
  await truncate(path, 65_537);
  expect((await failure(read(path))).message).toBe(`${name} is too large`);
 });
});

test("a signer file that is not JSON is refused without echoing it", async () => {
 await writeFile(path, "secretseed", { mode: 0o600 });
 const error = await failure(readSigner(path));
 expect(error.message).toBe("Signer file is not valid JSON");
 expect(`${String(error.stack)}${String(error.cause)}`).not.toContain("secretseed");
});

test("ordinary configuration that others can read still loads", async () => {
 await writeFile(path, "{\"a\":1}");
 await chmod(path, 0o644);
 expect(await readPrivateJson(path)).toEqual({ a: 1 });
});

test("the bus worker reports unsafe credentials by code and never connects", async () => {
 await writeFile(path, accountCreds(account));
 await chmod(path, 0o644);
 let started = 0;
 const connect = connectBusWorker(() => { started++; return Promise.reject(new Error("connected")); });
 const bus = { transport: { credentialsFile: path, servers: ["tls://bus.example.invalid:4222"] }, target: { account } } as Parameters<typeof connect>[0];
 expect(await failure(connect(bus, { issuer: signer.issuer, seed: Buffer.alloc(32, 1) }, root))).toMatchObject({ code: "credentials" });
 expect(started).toBe(0);
});

test("the bus worker command refuses a signer that others can read before it reads the bus", async () => {
 await writeFile(join(root, "empty.json"), "{}", { mode: 0o600 });
 await writeFile(path, JSON.stringify(signer));
 await chmod(path, 0o644);
 const run = runBusWorkerCommand({ config: join(root, "empty.json"), executorConfig: join(root, "empty.json"), signer: path, outboxRoot: root }, AbortSignal.abort());
 expect((await failure(run)).message).toContain("without group/world access");
});

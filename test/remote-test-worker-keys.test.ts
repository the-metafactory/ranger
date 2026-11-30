import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { PassKeyRefused, StaleKeyOperator, createPassKeyOperator, openKeyLedger, withPassKey } from "../src/remote-test/worker-keys.ts";

const MANAGEMENT = "sk-or-management";
interface Call { method: string; url: string; auth: string | null; body: unknown }

let dir: string;
let calls: Call[];
let live: Map<string, string>;
let counter: number;
let pageSize: number;
let failDelete: boolean;
let failMintAfterCreate: boolean;
beforeEach(() => {
 dir = mkdtempSync(join(tmpdir(), "worker-keys-"));
 calls = [];
 live = new Map();
 counter = 0;
 pageSize = 100;
 failDelete = false;
 failMintAfterCreate = false;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const fake = (async (input: string | URL | Request, init?: RequestInit) => {
 const url = input instanceof Request ? input.url : input.toString();
 const method = init?.method ?? "GET";
 const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
 calls.push({ method, url, auth: new Headers(init?.headers).get("authorization"), body });
 if (method === "POST") {
  counter += 1;
  live.set(`hash${counter}`, body.name);
  if (failMintAfterCreate) throw new Error("connection lost");
  return Response.json({ key: `sk-or-child-secret-${counter}`, data: { hash: `hash${counter}`, name: body.name, limit: body.limit } });
 }
 if (method === "DELETE") {
  if (failDelete) return new Response("no", { status: 500 });
  const hash = decodeURIComponent(url.split("/").pop()!);
  const existed = live.delete(hash);
  return existed ? Response.json({ deleted: true }) : new Response("gone", { status: 404 });
 }
 const offset = Number(new URL(url).searchParams.get("offset") ?? 0);
 return Response.json({ data: [...live].map(([hash, name]) => ({ hash, name })).slice(offset, offset + pageSize) });
}) as typeof fetch;

const operator = (path = join(dir, "keys.sqlite")) => {
 const ledger = openKeyLedger(path);
 return { ledger, op: createPassKeyOperator({ managementKey: MANAGEMENT, ledger }, fake) };
};

describe("per-pass OpenRouter key", () => {
 test("mints a child key limited to the pass budget and deletes it at pass end", async () => {
  const { op, ledger } = operator();
  const seenKey = await withPassKey(op, "pass-1", 2.5, async (key) => {
   expect(live.size).toBe(1);
   return key;
  });
  expect(seenKey).toBe("sk-or-child-secret-1");
  expect(calls[0]).toMatchObject({ method: "POST", url: "https://openrouter.ai/api/v1/keys", auth: `Bearer ${MANAGEMENT}`, body: { name: expect.stringMatching(/^ranger-pass-pass-1-[0-9a-f-]{36}$/), limit: 2.5 } });
  expect(calls[1]).toMatchObject({ method: "DELETE", url: "https://openrouter.ai/api/v1/keys/hash1" });
  expect(live.size).toBe(0);
  expect(ledger.rows()[0]).toMatchObject({ pass: "pass-1", hash: "hash1", state: "deleted" });
 });

 test("each pass gets a new key and the secret never reaches the ledger file", async () => {
  const path = join(dir, "keys.sqlite");
  const { op, ledger } = operator(path);
  const first = await withPassKey(op, "a", 1, async (key) => key);
  const second = await withPassKey(op, "b", 1, async (key) => key);
  expect(first).not.toBe(second);
  ledger.close();
  const raw = readFileSync(path).toString("latin1");
  expect(raw).not.toContain("sk-or-child-secret");
  expect(raw).not.toContain(MANAGEMENT);
 });

 test("deletes the key even when the pass fails", async () => {
  const { op } = operator();
  await expect(withPassKey(op, "boom", 1, async () => { throw new Error("pass failed"); })).rejects.toThrow("pass failed");
  expect(live.size).toBe(0);
 });

 test("a crash after mint leaves a ledger row that sweep deletes", async () => {
  const path = join(dir, "keys.sqlite");
  const first = operator(path);
  await first.op.mint("crashed", 1);
  first.ledger.close();
  expect(live.size).toBe(1);
  const second = operator(path);
  expect(await second.op.sweep()).toEqual(["crashed"]);
  expect(live.size).toBe(0);
  expect(second.ledger.outstanding()).toEqual([]);
 });

 test("a crash between the mint request and its response is found by name", async () => {
  const path = join(dir, "keys.sqlite");
  const first = operator(path);
  failMintAfterCreate = true;
  await expect(first.op.mint("lost", 1)).rejects.toThrow("connection lost");
  first.ledger.close();
  expect(live.size).toBe(1);
  const second = operator(path);
  expect(await second.op.sweep()).toEqual(["lost"]);
  expect(live.size).toBe(0);
 });

 test("a failed delete keeps the row outstanding so sweep retries", async () => {
  const { op, ledger } = operator();
  failDelete = true;
  await expect(withPassKey(op, "stuck", 1, async () => "ok")).rejects.toThrow("HTTP 500");
  expect(ledger.outstanding()).toHaveLength(1);
  failDelete = false;
  expect(await op.sweep()).toEqual(["stuck"]);
  expect(live.size).toBe(0);
 });

 test("sweep treats an already deleted key as done", async () => {
  const { op } = operator();
  await op.mint("gone", 1);
  live.clear();
  expect(await op.sweep()).toEqual(["gone"]);
 });

 test("a newer operator fences the older one", async () => {
  const path = join(dir, "keys.sqlite");
  const old = operator(path);
  const minted = await old.op.mint("old", 1);
  const fresh = operator(path);
  await expect(old.op.mint("late", 1)).rejects.toBeInstanceOf(StaleKeyOperator);
  await expect(minted.release()).rejects.toBeInstanceOf(StaleKeyOperator);
  expect(await fresh.op.sweep()).toEqual(["old"]);
  expect(live.size).toBe(0);
 });

 test("a stale operator deletes the key it just minted instead of leaking it", async () => {
  const path = join(dir, "keys.sqlite");
  const old = operator(path);
  const slowFetch = (async (input: string | URL | Request, init?: RequestInit) => {
   const response = await fake(input, init);
   if (init?.method === "POST") operator(path);
   return response;
  }) as typeof fetch;
  const op = createPassKeyOperator({ managementKey: MANAGEMENT, ledger: old.ledger }, slowFetch);
  await expect(op.mint("race", 1)).rejects.toBeInstanceOf(StaleKeyOperator);
  expect(live.size).toBe(0);
 });

 test("a stale operator's sweep revokes nothing", async () => {
  const path = join(dir, "keys.sqlite");
  const old = operator(path);
  const fresh = operator(path);
  await fresh.op.mint("current", 1);
  await expect(old.op.sweep()).rejects.toBeInstanceOf(StaleKeyOperator);
  expect(live.size).toBe(1);
 });

 test("a sweep that retires a pending mint makes the late key get deleted", async () => {
  const path = join(dir, "keys.sqlite");
  let clock = 1_000;
  const ledger = openKeyLedger(path);
  const late = (async (input: string | URL | Request, init?: RequestInit) => {
   if (init?.method === "POST") {
    clock += 200_000;
    expect(await op.sweep()).toEqual([]);
    clock += 4_000_000;
    expect(await op.sweep()).toEqual([]);
   }
   return fake(input, init);
  }) as typeof fetch;
  const op = createPassKeyOperator({ managementKey: MANAGEMENT, ledger }, late, () => clock);
  await expect(op.mint("pending", 1)).rejects.toBeInstanceOf(PassKeyRefused);
  expect(live.size).toBe(0);
  expect(ledger.outstanding()).toEqual([]);
 });

 test("sweep does not retire a pending row whose key was recorded during the sweep", async () => {
  const path = join(dir, "keys.sqlite");
  let clock = 1_000;
  const ledger = openKeyLedger(path);
  ledger.begin("p", "ranger-pass-p-x", clock);
  clock += 200_000;
  let recorded = false;
  const racing = (async (input: string | URL | Request, init?: RequestInit) => {
   const response = await fake(input, init);
   if ((!init?.method || init.method === "GET") && !recorded) { recorded = true; ledger.minted("p", "hashX"); }
   return response;
  }) as typeof fetch;
  const op = createPassKeyOperator({ managementKey: MANAGEMENT, ledger }, racing, () => clock);
  expect(await op.sweep()).toEqual([]);
  expect(ledger.outstanding()).toMatchObject([{ pass: "p", hash: "hashX" }]);
 });

 test("opens a ledger from the prior schema and gives pending mints a fresh grace period", async () => {
  const path = join(dir, "keys.sqlite");
  const old = new Database(path, { create: true });
  old.run("CREATE TABLE meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch INTEGER NOT NULL); INSERT INTO meta VALUES(1,3); CREATE TABLE keys (pass TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT, state TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 0); INSERT INTO keys(pass,name,hash,state) VALUES('a','ranger-pass-a-x','h1','minted'),('b','ranger-pass-b-x',NULL,'minting');");
  old.close();
  live.set("h1", "ranger-pass-a-x");
  const ledger = openKeyLedger(path);
  const op = createPassKeyOperator({ managementKey: MANAGEMENT, ledger }, fake);
  expect(await op.sweep()).toEqual(["a"]);
  expect(live.size).toBe(0);
  expect(ledger.outstanding().map((row) => row.pass)).toEqual(["b"]);
 });

 test("sweep keeps a pending mint with no key yet until the grace period ends", async () => {
  const path = join(dir, "keys.sqlite");
  let clock = 1_000;
  const ledger = openKeyLedger(path);
  const op = createPassKeyOperator({ managementKey: MANAGEMENT, ledger }, fake, () => clock);
  ledger.begin("p", "ranger-pass-p-x", clock);
  expect(await op.sweep()).toEqual([]);
  expect(ledger.outstanding()).toHaveLength(1);
  clock += 200_000;
  expect(await op.sweep()).toEqual([]);
  expect(ledger.outstanding()).toHaveLength(1);
  clock += 4_000_000;
  expect(await op.sweep()).toEqual([]);
  expect(ledger.outstanding()).toMatchObject([{ pass: "p", hash: null }]);
 });

 test("sweep does not revoke a listed key whose hash the mint recorded during the listing", async () => {
  const path = join(dir, "keys.sqlite");
  let clock = 1_000;
  const ledger = openKeyLedger(path);
  ledger.begin("p", "ranger-pass-p-x", clock);
  live.set("hashX", "ranger-pass-p-x");
  clock += 200_000;
  let recorded = false;
  const racing = (async (input: string | URL | Request, init?: RequestInit) => {
   const response = await fake(input, init);
   if (!recorded && (!init?.method || init.method === "GET")) { recorded = true; ledger.minted("p", "hashX"); }
   return response;
  }) as typeof fetch;
  const op = createPassKeyOperator({ managementKey: MANAGEMENT, ledger }, racing, () => clock);
  expect(await op.sweep()).toEqual([]);
  expect(live.has("hashX")).toBe(true);
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
 });

 test("crash recovery finds a lost key on a later list page and spares same-pass keys of other ledgers", async () => {
  pageSize = 1;
  const a = operator(join(dir, "a.sqlite"));
  const b = operator(join(dir, "b.sqlite"));
  const bKey = await b.op.mint("same", 1);
  failMintAfterCreate = true;
  await expect(a.op.mint("same", 1)).rejects.toThrow("connection lost");
  failMintAfterCreate = false;
  a.ledger.close();
  const a2 = operator(join(dir, "a.sqlite"));
  expect(await a2.op.sweep()).toEqual(["same"]);
  expect(live.has(bKey.hash)).toBe(true);
  expect(live.size).toBe(1);
 });

 test("refuses a bad budget, a bad pass id and a repeated pass", async () => {
  const { op } = operator();
  await expect(op.mint("ok", 0)).rejects.toThrow("positive");
  await expect(op.mint("bad id", 1)).rejects.toThrow("Pass id");
  await op.mint("dup", 1);
  await expect(op.mint("dup", 1)).rejects.toThrow("already has");
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
 });
});

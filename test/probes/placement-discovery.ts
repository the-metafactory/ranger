import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { setSystemTime } from "bun:test";

function checkout(path: string, revision: string) {
 const cwd = resolve(path);
 const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
 assert.equal(git("rev-parse", "HEAD"), revision);
 assert.equal(git("status", "--porcelain"), "", "Use clean sibling checkouts");
 return (file: string) => import(resolve(cwd, file));
}

const cortex = checkout(process.argv[2] ?? "../cortex", "b08db0cfab1b9532cd8c85d89c25d4d4818d307e");
const myelin = checkout(process.argv[3] ?? "../myelin", "d4f8e00e59e22a4f2357e7c51cf53bac6f95eeb3");
const { OfferingSchema } = await cortex("src/common/types/offering.ts");
const { utils, getPublicKeyAsync } = await myelin("node_modules/@noble/ed25519");
const { createInMemoryRegistry } = await myelin("src/identity/registry.ts");
const { signBidResponse, verifyBidResponse } = await myelin("src/bidding/response.ts");
const { collectBids } = await myelin("src/bidding/collector.ts");
const { selectWinner } = await myelin("src/bidding/selection.ts");
const registry = createInMemoryRegistry();
const taskId = crypto.randomUUID();
const a = "did:mf:peer-a", b = "did:mf:peer-b";
const strategy = "lowest-load";
const now = Date.now();
const fresh = { repository: "example/project", runtime: "codex", isolation: "container", slots: 1, observed: now };
const offer = OfferingSchema.parse({ capability: "worker.codex", scopes: ["local"] });
interface Bid { bidder: string; signed_by: { at: string } }

async function signer(did: string, load: number) {
 const key = utils.randomSecretKey();
 registry.add({ id: did, network: "metafactory", public_key: Buffer.from(await getPublicKeyAsync(key)).toString("base64"),
  type: "agent", created_at: "2019-01-01T00:00:00Z" });
 return () => signBidResponse({ task_id: taskId, bidder: did, load, capability_match: 1 },
  { did, privateKey: Buffer.from(key).toString("base64") });
}

const signA = await signer(a, 0), signB = await signer(b, 0.5);
async function signedAt(sign: () => Promise<Bid>, at: number) {
 setSystemTime(new Date(at));
 try { return await sign(); } finally { setSystemTime(); }
}
const current = await signedAt(signA, now);
const old = await signedAt(signA, Date.UTC(2020, 0, 1));
const other = await signedAt(signB, now);
assert.equal((await verifyBidResponse(current, createInMemoryRegistry())).valid, false);
assert.equal((await verifyBidResponse({ ...current, load: 1 }, registry)).valid, false);

async function discover(first: Bid, second: Bid) {
 const result = await collectBids({ taskId, registry, deadlineMs: 100, selectionStrategy: strategy,
  source: async (accept: (bid: Bid) => Promise<void>) => {
   await accept(first);
   await accept(second);
   return { unsubscribe: () => Promise.resolve() };
  } });
 assert.equal(result.drops.length, 0);
 assert.equal(result.bids.length, 2);
 assert.equal(result.outcome.winner.bidder, a);
 return result.bids as Bid[];
}

const candidates = await discover(current, other);
const stale = await discover(old, other);
const recent = (at: number) => at <= now && now - at <= 120_000;
function winner(bids: Bid[], change: Partial<typeof fresh>, allowed = [a, b]) {
 const rows = new Map([[a, { ...fresh, ...change }], [b, fresh]]);
 const eligible = bids.filter(({ bidder, signed_by }) => {
  const row = rows.get(bidder);
  return row && allowed.includes(bidder) && recent(Date.parse(signed_by.at)) && recent(row.observed) &&
   row.repository === fresh.repository && `worker.${row.runtime}` === offer.capability &&
   row.isolation === fresh.isolation && Number.isSafeInteger(row.slots) && row.slots > 0;
 });
 return selectWinner(eligible, strategy)?.winner.bidder;
}

assert.equal(winner(candidates, {}), a);
assert.equal(winner(await discover(other, current), {}), a);
assert.equal(winner(candidates, {}, [b]), b);
assert.equal(winner(candidates, {}, []), undefined);
assert.equal(winner(stale, {}), b);
for (const change of [{ observed: now - 121_000 }, { observed: now + 1 }, { repository: "other" },
 { runtime: "other" }, { isolation: "none" }, { slots: 0 }]) {
 assert.equal(winner(candidates, change), b, JSON.stringify(change));
}
console.log("Verified two signed bids, stale bid and observation, allowlist, runtime, repository, isolation and capacity.");

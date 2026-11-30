import { Database } from "bun:sqlite";
import { z } from "zod";

export const OPENROUTER_KEYS_URL = "https://openrouter.ai/api/v1/keys";
export const PASS_KEY_NAME_PREFIX = "ranger-pass-";
const REQUEST_TIMEOUT_MS = 15_000;
const PENDING_MINT_GRACE_MS = 120_000;
const PENDING_MINT_RETAIN_MS = 3_600_000;
const PASS_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class StaleKeyOperator extends Error {
 constructor() { super("Pass key ledger was taken over by a newer operator"); }
}
export class PassKeyRefused extends Error {}

type State = "minting" | "revoking" | "minted" | "deleted";
export interface KeyRow { pass: string; name: string; hash: string | null; state: State; created: number }

export class KeyLedger {
 constructor(private db: Database, private epoch: number) {}
 private tx<T>(fn: () => T): T { return this.db.transaction(() => { this.assertCurrent(); return fn(); }).immediate(); }
 assertCurrent() {
  const row = this.db.query("SELECT epoch FROM meta WHERE singleton=1").get() as { epoch: number };
  if (row.epoch !== this.epoch) throw new StaleKeyOperator();
 }
 close() { this.db.close(); }
 begin(pass: string, name: string, created: number) {
  this.tx(() => {
   const row = this.db.query("SELECT state FROM keys WHERE pass=?").get(pass) as { state: State } | null;
   if (row) throw new PassKeyRefused(`Pass ${pass} already has a key row`);
   this.db.query("INSERT INTO keys(pass,name,hash,state,created) VALUES(?,?,NULL,'minting',?)").run(pass, name, created);
  });
 }
 minted(pass: string, hash: string) {
  this.tx(() => {
   const result = this.db.query("UPDATE keys SET hash=?,state='minted' WHERE pass=? AND state='minting'").run(hash, pass);
   if (result.changes !== 1) throw new PassKeyRefused(`Pass ${pass} was closed before its key was recorded`);
  });
 }
 deleted(pass: string) {
  this.tx(() => { this.db.query("UPDATE keys SET state='deleted' WHERE pass=?").run(pass); });
 }
 retirePending(pass: string): boolean {
  return this.tx(() => this.db.query("UPDATE keys SET state='deleted' WHERE pass=? AND state IN ('minting','revoking') AND hash IS NULL").run(pass).changes === 1);
 }
 claimPending(pass: string): boolean {
  return this.tx(() => {
   const row = this.db.query("SELECT state,hash FROM keys WHERE pass=?").get(pass) as { state: State; hash: string | null } | null;
   if (row?.hash !== null) return false;
   if (row.state === "minting") this.db.query("UPDATE keys SET state='revoking' WHERE pass=? AND state='minting' AND hash IS NULL").run(pass);
   return true;
  });
 }
 outstanding(): KeyRow[] {
  return this.tx(() => this.db.query("SELECT pass,name,hash,state,created FROM keys WHERE state!='deleted' ORDER BY pass").all() as KeyRow[]);
 }
 rows(): KeyRow[] {
  return this.db.query("SELECT pass,name,hash,state,created FROM keys ORDER BY pass").all() as KeyRow[];
 }
}

export function openKeyLedger(path: string): KeyLedger {
 const db = new Database(path, { create: true });
 db.run("PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;");
 const epoch = db.transaction(() => {
  const legacy = db.query("SELECT name FROM pragma_table_info('keys')").all() as { name: string }[];
  if (legacy.length > 0 && !legacy.some((column) => column.name === "created")) {
   db.run(`ALTER TABLE keys ADD COLUMN created INTEGER NOT NULL DEFAULT ${Math.trunc(Date.now())}`);
  }
  db.run(`CREATE TABLE IF NOT EXISTS meta (singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS keys (pass TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT, state TEXT NOT NULL, created INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS keys_outstanding ON keys(pass) WHERE state!='deleted';
   INSERT OR IGNORE INTO meta(singleton,epoch) VALUES(1,0);
   UPDATE meta SET epoch=epoch+1 WHERE singleton=1;`);
  return (db.query("SELECT epoch FROM meta WHERE singleton=1").get() as { epoch: number }).epoch;
 }).immediate();
 return new KeyLedger(db, epoch);
}

const MintedSchema = z.object({ key: z.string().min(1).max(4096), data: z.object({ hash: z.string().min(1).max(512) }) });
const ListSchema = z.object({ data: z.array(z.object({ hash: z.string().min(1), name: z.string().nullish() })) });

const OptionsSchema = z.object({
 managementKey: z.string().min(1).max(4096),
 ledger: z.instanceof(KeyLedger),
 baseUrl: z.string().url().default(OPENROUTER_KEYS_URL),
}).strict();

export interface PassKey {
 key: string;
 hash: string;
 release(): Promise<void>;
}

export interface PassKeyOperator {
 mint(pass: string, budgetUsd: number): Promise<PassKey>;
 sweep(): Promise<string[]>;
}

export function passKeyName(pass: string): string {
 if (!PASS_ID.test(pass)) throw new PassKeyRefused("Pass id must be 1-128 characters of letters, digits, '.', '_' or '-'");
 return `${PASS_KEY_NAME_PREFIX}${pass}-${crypto.randomUUID()}`;
}

export function createPassKeyOperator(input: z.input<typeof OptionsSchema>, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): PassKeyOperator {
 const { managementKey, ledger, baseUrl } = OptionsSchema.parse(input);
 const root = baseUrl.replace(/\/$/, "");
 const call = (method: string, path: string, body?: unknown) => fetchImpl(`${root}${path}`, {
  method,
  headers: { Authorization: `Bearer ${managementKey}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
  body: body === undefined ? undefined : JSON.stringify(body),
  signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
 });
 const remove = async (hash: string) => {
  const response = await call("DELETE", `/${encodeURIComponent(hash)}`);
  if (!response.ok && response.status !== 404) throw new Error(`OpenRouter key delete failed: HTTP ${response.status}`);
 };
 const listByName = async (wanted: Set<string>): Promise<Map<string, string[]>> => {
  const byName = new Map<string, string[]>();
  const seen = new Set<string>();
  for (let offset = 0; ; ) {
   const response = await call("GET", `?offset=${offset}`);
   if (!response.ok) throw new Error(`OpenRouter key list failed: HTTP ${response.status}`);
   const page = ListSchema.parse(await response.json()).data;
   const fresh = page.filter((entry) => !seen.has(entry.hash));
   if (fresh.length === 0) return byName;
   for (const entry of fresh) {
    seen.add(entry.hash);
    if (entry.name && wanted.has(entry.name)) byName.set(entry.name, [...(byName.get(entry.name) ?? []), entry.hash]);
   }
   offset += page.length;
  }
 };
 return {
  async mint(pass, budgetUsd) {
   if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) throw new PassKeyRefused("Pass budget must be a positive number");
   const name = passKeyName(pass);
   ledger.begin(pass, name, now());
   const response = await call("POST", "", { name, limit: budgetUsd });
   if (!response.ok) {
    if (response.status >= 400 && response.status < 500) ledger.retirePending(pass);
    throw new Error(`OpenRouter key mint failed: HTTP ${response.status}`);
   }
   const minted = MintedSchema.parse(await response.json());
   try {
    ledger.minted(pass, minted.data.hash);
   } catch (error) {
    await remove(minted.data.hash);
    throw error;
   }
   let released = false;
   return {
    key: minted.key,
    hash: minted.data.hash,
    async release() {
     if (released) return;
     await remove(minted.data.hash);
     ledger.deleted(pass);
     released = true;
    },
   };
  },
  async sweep() {
   const removed: string[] = [];
   const rows = ledger.outstanding();
   let listing: Map<string, string[]> | null = null;
   let listedAt = 0;
   for (const row of rows) {
    let hashes: string[];
    if (row.hash !== null) hashes = [row.hash];
    else {
     if (!listing) {
      listedAt = now();
      listing = await listByName(new Set(rows.filter((candidate) => candidate.hash === null).map((candidate) => candidate.name)));
     }
     hashes = listing.get(row.name) ?? [];
     if (hashes.length === 0 && listedAt - row.created < PENDING_MINT_GRACE_MS) continue;
     if (!ledger.claimPending(row.pass)) continue;
     if (hashes.length === 0 && listedAt - row.created < PENDING_MINT_RETAIN_MS) continue;
    }
    for (const hash of hashes) {
     ledger.assertCurrent();
     await remove(hash);
    }
    if (row.hash === null) {
     if (!ledger.retirePending(row.pass)) continue;
    } else ledger.deleted(row.pass);
    removed.push(row.pass);
   }
   return removed;
  },
 };
}

export async function withPassKey<T>(operator: PassKeyOperator, pass: string, budgetUsd: number, run: (key: string) => Promise<T>): Promise<T> {
 const minted = await operator.mint(pass, budgetUsd);
 try {
  return await run(minted.key);
 } finally {
  await minted.release();
 }
}

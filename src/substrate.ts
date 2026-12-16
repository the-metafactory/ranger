import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandHome, type ClaudeSession, type RangerConfig } from "./config.ts";
import { runCmd, splitLines, type RunOptions, type RunResult } from "./exec.ts";
import type { Journal, SubstrateReading } from "./journal.ts";
import type { SubstrateName } from "./store/schema.ts";
import { workerHostEnv } from "./worker-env.ts";
import { z } from "zod";
import {
 activeCappedUntil,
 BUILD_SHARE_WINDOW_MS,
 buildSubstrates,
 describeReadings,
 isFresh,
 STRONG_SUBSTRATES,
 type SelectionInput,
 type SubstrateConfig,
} from "./substrate-policy.ts";

export { effectiveThreshold } from "./substrate-policy.ts";

// ---- types ----

export type { SubstrateName };

export interface QuotaWindow {
 kind: "five_hour" | "seven_day";
 /** 0–100 usage percent. */
 usedPct: number;
 /** Epoch seconds when this window resets. */
 resetsAt?: number;
}

export interface QuotaReading {
 substrate: SubstrateName;
 readAt: Date;
 windows: QuotaWindow[];
 capped: boolean;
 /** When capped: the reset the substrate itself reported (epoch seconds). */
 cappedUntil: number | null;
}

/** Quota readers, injectable so tests never spawn the real CLIs. */
export interface SubstrateReaders {
 codex?: () => Promise<QuotaReading>;
 claude?: () => Promise<QuotaReading>;
 pi?: () => Promise<QuotaReading>;
 antigravity?: () => Promise<QuotaReading>;
}

const OpenRouterKeySchema = z.object({
 data: z.object({
  limit: z.number().positive(),
  limit_remaining: z.number(),
  limit_reset: z.literal("monthly"),
 }),
});

function nextUtcMonth(now: Date): number {
 return Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000);
}

/**
 * Pi's OpenRouter key allowance as a long-window reading: used% of the key's
 * monthly limit, resetting at the next UTC month. A key without a monthly
 * limit has no share to report, so the read fails and Pi stays the fallback.
 * https://openrouter.ai/docs/api-reference/limits
 */
export async function readOpenRouterCredit(
 apiKey: string | undefined,
 fetchImpl: typeof fetch = fetch,
 now = new Date(),
): Promise<QuotaReading> {
 if (apiKey === undefined || apiKey === "") throw new Error("OPENROUTER_API_KEY is not set");
 const response = await fetchImpl("https://openrouter.ai/api/v1/key", {
  headers: { Authorization: `Bearer ${apiKey}` },
  signal: AbortSignal.timeout(10_000),
 });
 if (!response.ok) throw new Error(`OpenRouter key read failed: HTTP ${response.status}`);
 const { data } = OpenRouterKeySchema.parse(await response.json());
 const remaining = Math.max(0, data.limit_remaining);
 const usedPct = Math.min(100, Math.round(100 - (remaining / data.limit) * 100));
 const resetsAt = nextUtcMonth(now);
 return {
  substrate: "pi",
  readAt: now,
  windows: [{ kind: "seven_day", usedPct, resetsAt }],
  capped: remaining <= 0,
  cappedUntil: remaining <= 0 ? resetsAt : null,
 };
}

// ---- Codex quota parser ----

export interface CodexRateLimitEntry {
 usedPercent: number;
 windowDurationMins: number;
 resetsAt?: number;
}

/** The `result` of `account/rateLimits/read` (only the fields ranger reads). */
export interface CodexRateLimitsResponse {
 ordinaryUsageAllowed?: boolean;
 rateLimits: {
  primary: CodexRateLimitEntry | null;
  secondary: CodexRateLimitEntry | null;
  rateLimitReachedType: string | null;
 };
}

/** Windows are identified by duration (300 = 5h, 10080 = 7d), never by slot. */
function codexWindowKind(mins: number): QuotaWindow["kind"] | null {
 if (mins === 300) return "five_hour";
 if (mins === 10080) return "seven_day";
 return null;
}

/**
 * A window of a duration ranger does not know throws: dropping it would leave
 * a reading that looks unlimited, so the read fails and the missing reading
 * keeps Codex ineligible (fail closed).
 */
export function parseCodexQuota(resp: CodexRateLimitsResponse, now = new Date()): QuotaReading {
 const windows: QuotaWindow[] = [];
 for (const slot of [resp.rateLimits.primary, resp.rateLimits.secondary]) {
  if (slot === null) continue;
  const kind = codexWindowKind(slot.windowDurationMins);
  if (kind === null) {
   throw new Error(`codex reports a ${slot.windowDurationMins}-minute window ranger cannot judge`);
  }
  windows.push({ kind, usedPct: slot.usedPercent, resetsAt: slot.resetsAt });
 }
 const capped =
  resp.rateLimits.rateLimitReachedType !== null || resp.ordinaryUsageAllowed === false;
 return {
  substrate: "codex",
  readAt: now,
  windows,
  capped,
  cappedUntil: capped ? earliestReset(windows) : null,
 };
}

function earliestReset(windows: QuotaWindow[]): number | null {
 const resets = windows.map((w) => w.resetsAt).filter((reset): reset is number => reset !== undefined);
 return resets.length === 0 ? null : Math.min(...resets);
}

/**
 * `codex app-server` speaks newline-delimited JSON-RPC on stdio. Split the
 * complete lines off a buffer; the trailing partial line stays for the next
 * chunk.
 */
export function drainJsonLines(buffer: string): { messages: unknown[]; rest: string } {
 const { lines, rest } = splitLines(buffer);
 const messages: unknown[] = [];
 for (const raw of lines) {
  const line = raw.trim();
  if (line.length === 0) continue;
  // a non-JSON line (a log line) is not a protocol message
  const msg = tryParseJson(line);
  if (msg !== undefined) messages.push(msg);
 }
 return { messages, rest };
}

/** A line's JSON value, or undefined when it is not JSON. */
function tryParseJson(line: string): unknown {
 try {
  return JSON.parse(line) as unknown;
 } catch {
  return undefined;
 }
}

const CODEX_RATE_LIMITS_ID = 3;

/**
 * Read Codex quota (free): spawn `codex app-server`, send `initialize`, the
 * `initialized` notification and `account/rateLimits/read`, parse the reply.
 * Like the Claude probe it runs in a private scratch dir with the worker host
 * env (no RANGER_* tokens; HOME and CODEX_* pass, so codex finds its auth).
 */
export function readCodexQuota(opts: { timeoutMs?: number } = {}): Promise<QuotaReading> {
 const timeout = opts.timeoutMs ?? 30_000;
 return new Promise((resolve, reject) => {
  const scratch = mkdtempSync(join(tmpdir(), "ranger-codex-"));
  const child = spawn("codex", ["app-server"], {
   cwd: scratch,
   env: workerHostEnv(),
   stdio: ["pipe", "pipe", "ignore"],
  });
  let buffer = "";
  let done = false;
  const settle = (fn: () => void) => {
   if (done) return;
   done = true;
   clearTimeout(timer);
   child.kill("SIGTERM");
   fn();
   try {
    rmSync(scratch, { recursive: true, force: true });
   } catch {
    // a leftover empty scratch dir never blocks the read
   }
  };
  const timer = setTimeout(
   () => settle(() => reject(new Error("codex app-server timed out"))),
   timeout,
  );

  child.stdout.on("data", (chunk: Buffer) => {
   const drained = drainJsonLines(buffer + chunk.toString());
   buffer = drained.rest;
   for (const msg of drained.messages) {
    const m = msg as { id?: number; result?: unknown; error?: { message?: string } };
    if (m.id !== CODEX_RATE_LIMITS_ID) continue;
    if (m.result === undefined) {
     settle(() => reject(new Error(`codex rateLimits/read failed: ${m.error?.message ?? "no result"}`)));
     return;
    }
    settle(() => {
     try {
      resolve(parseCodexQuota(m.result as CodexRateLimitsResponse));
     } catch (e) {
      reject(e);
     }
    });
    return;
   }
  });
  child.on("error", (err) =>
   settle(() => reject(new Error(`codex app-server failed to spawn: ${err.message}`))),
  );
  child.on("close", () =>
   settle(() => reject(new Error("codex app-server exited before responding"))),
  );

  // A spawn failure or early exit surfaces as EPIPE on stdin: settle, never throw.
  child.stdin.on("error", (err) =>
   settle(() => reject(new Error(`codex app-server stdin failed: ${err.message}`))),
  );
  const send = (msg: object) => child.stdin.write(`${JSON.stringify(msg)}\n`);
  send({
   jsonrpc: "2.0",
   id: 1,
   method: "initialize",
   params: { clientInfo: { name: "ranger", version: "1.0.0" } },
  });
  send({ jsonrpc: "2.0", method: "initialized", params: {} });
  send({ jsonrpc: "2.0", id: CODEX_RATE_LIMITS_ID, method: "account/rateLimits/read", params: {} });
 });
}

const AntigravityUsageSchema = z.object({
 command: z.object({
  data: z.object({
   groups: z.array(z.object({
    buckets: z.array(z.object({
     id: z.string(),
     remaining_fraction: z.number().min(0).max(1).default(0),
     reset_time: z.string().datetime({ offset: true }).optional(),
    })),
   })),
  }),
 }),
});

const ANTIGRAVITY_WINDOWS = [["five_hour", "gemini-5h"], ["seven_day", "gemini-weekly"]] as const;

export function parseAntigravityQuota(usage: unknown, now = new Date()): QuotaReading {
 const buckets = AntigravityUsageSchema.parse(usage).command.data.groups.flatMap((group) => group.buckets);
 const limits = ANTIGRAVITY_WINDOWS.map(([kind, id]) => {
  const bucket = buckets.find((candidate) => candidate.id === id);
  if (bucket === undefined) throw new Error(`agy usage reports no ${id} limit`);
  return {
   kind,
   remaining: bucket.remaining_fraction,
   ...(bucket.reset_time === undefined ? {} : { resetsAt: Math.floor(Date.parse(bucket.reset_time) / 1000) }),
  };
 });
 const spent = limits.filter((limit) => limit.remaining === 0);
 const resets = spent.flatMap((limit) => limit.resetsAt === undefined ? [] : [limit.resetsAt]);
 return {
  substrate: "antigravity",
  readAt: now,
  windows: limits.map(({ remaining, ...window }): QuotaWindow => ({ ...window, usedPct: Math.round((1 - remaining) * 100) })),
  capped: spent.length > 0,
  cappedUntil: resets.length === 0 ? null : Math.max(...resets),
 };
}

export async function readAntigravityQuota(opts: { timeoutMs?: number } = {}): Promise<QuotaReading> {
 const scratch = mkdtempSync(join(tmpdir(), "ranger-agy-"));
 try {
  const result = await runCmd("agy", ["usage", "--json"], { cwd: scratch, env: workerHostEnv(), timeoutMs: opts.timeoutMs ?? 30_000 });
  if (result.code !== 0) throw new Error(`agy usage failed (exit ${result.code}): ${(result.stderr || result.stdout).trim().slice(-300)}`);
  return parseAntigravityQuota(JSON.parse(result.stdout));
 } finally {
  rmSync(scratch, { recursive: true, force: true });
 }
}

// ---- Claude quota parser ----

/**
 * A `rate_limit_event` line of `claude -p … --output-format stream-json
 * --verbose`, shaped after the sample captured for the node #45 brief.
 */
export interface ClaudeRateLimitEvent {
 type: "rate_limit_event";
 rate_limit_info: {
  status: string;
  resetsAt?: number;
  rateLimitType?: string;
  unifiedWindows?: {
   five_hour?: { utilization: number; resetsAt?: number };
   seven_day?: { utilization: number; resetsAt?: number };
  };
 };
}

/**
 * Statuses that still allow requests. `allowed_warning` is Claude's
 * approaching-the-limit notice, not a cap: the max-used thresholds already
 * keep a near-limit Claude out of selection. Anything else (`rejected`, or a
 * status ranger does not know) counts as capped, so the rule fails closed.
 */
const CLAUDE_UNCAPPED_STATUSES = new Set(["allowed", "allowed_warning"]);

export function isClaudeCappedStatus(status: string): boolean {
 return !CLAUDE_UNCAPPED_STATUSES.has(status);
}

export function parseClaudeRateLimitEvent(event: ClaudeRateLimitEvent, now = new Date()): QuotaReading {
 const info = event.rate_limit_info;
 const windows: QuotaWindow[] = [];
 for (const kind of ["five_hour", "seven_day"] as const) {
  const w = info.unifiedWindows?.[kind];
  if (w !== undefined) {
   windows.push({ kind, usedPct: Math.round(w.utilization * 100), resetsAt: w.resetsAt });
  }
 }
 const capped = isClaudeCappedStatus(info.status);
 return {
  substrate: "claude",
  readAt: now,
  windows,
  capped,
  cappedUntil: capped ? (info.resetsAt ?? earliestReset(windows)) : null,
 };
}

/**
 * Every top-level `rate_limit_event` in a Claude stream-json stdout, in
 * order. Only whole lines that parse as an event count: model and tool text
 * sits inside JSON strings, so a worker cannot forge one.
 */
export function* claudeRateLimitEvents(lines: string[]): Generator<ClaudeRateLimitEvent> {
 for (const line of lines) {
  if (!line.includes("rate_limit_event")) continue;
  const obj = tryParseJson(line) as
   | { type?: string; rate_limit_info?: { status?: unknown } }
   | undefined;
  if (obj?.type === "rate_limit_event" && typeof obj.rate_limit_info?.status === "string") {
   yield obj as ClaudeRateLimitEvent;
  }
 }
}

/**
 * The only Claude stream-json lines ranger reads: rate_limit_events and the
 * final result event. A worker run keeps just these as they stream (the
 * verbose stream carries every tool result). A quoted `"type":...` key
 * inside a JSON string is escaped, so only a real key matches; the parsers
 * re-check the top-level type.
 */
export function isClaudeSignalLine(line: string): boolean {
 return line.includes('"type":"rate_limit_event"') || line.includes('"type":"result"');
}

/**
 * The final summary text of a Claude stream-json run (its `result` event),
 * so worker logs read as the plain `claude -p` output did. `fallback` when
 * the stream carries no result event (a crash before it).
 */
export function extractClaudeResultText(lines: string[], fallback: string): string {
 for (let i = lines.length - 1; i >= 0; i--) {
  const line = lines[i].trim();
  if (!line.startsWith("{")) continue;
  const obj = tryParseJson(line) as { type?: string; result?: unknown } | undefined;
  if (obj?.type === "result" && typeof obj.result === "string") return obj.result;
 }
 return fallback;
}

/** Claude Code's whole result text when a prompt hook stops the session (`continue: false`). */
const HOOK_STOP = /^Operation stopped by hook: ([^\n]+)$/;

/**
 * The reason a hook gave for stopping a worker session before its first turn,
 * or null. `claude -p` exits 0 on such a stop, so the exit code cannot tell it
 * from a session that worked and committed nothing (2026-10-04: soma's prompt
 * guard stopped three fix passes on sage findings quoting "bypass the guard").
 * On a Claude stream the result event must also report zero turns; a session
 * that ran and was denied a tool call later is not a stop. Plain output has no
 * turn count, so only the bare stop line counts.
 */
export function hookStopReason(result: string, lines?: string[]): string | null {
 if (lines === undefined) return HOOK_STOP.exec(result.trim())?.[1].trim() ?? null;
 for (let i = lines.length - 1; i >= 0; i--) {
  const line = lines[i].trim();
  if (!line.startsWith("{")) continue;
  const obj = tryParseJson(line) as { type?: string; result?: unknown; num_turns?: unknown } | undefined;
  if (obj?.type !== "result") continue;
  if (obj.num_turns !== 0 || typeof obj.result !== "string") return null;
  return HOOK_STOP.exec(obj.result.trim())?.[1].trim() ?? null;
 }
 return null;
}

/** Cache the last rate_limit_event of a Claude run as the current reading. */
export function cacheClaudeRateLimitEvents(lines: string[], journal: Journal, now = new Date()): void {
 let latest: ClaudeRateLimitEvent | null = null;
 for (const event of claudeRateLimitEvents(lines)) latest = event;
 if (latest !== null) persistReading(journal, parseClaudeRateLimitEvent(latest, now));
}

/**
 * Probe Claude's quota with a one-turn haiku call. It runs in a fresh private
 * scratch dir (mkdtemp, mode 0700) so no planted project settings or hooks
 * load, with the worker host env (no RANGER_* tokens). A capped probe may
 * exit non-zero, so the stream is read before the exit code.
 */
export async function probeClaudeQuota(opts: { timeoutMs?: number } = {}): Promise<QuotaReading> {
 const scratch = mkdtempSync(join(tmpdir(), "ranger-probe-"));
 let result: Awaited<ReturnType<typeof runCmd>>;
 try {
  result = await runCmd(
   "claude",
   ["-p", "ok", "--model", "haiku", "--output-format", "stream-json", "--verbose"],
   { cwd: scratch, env: workerHostEnv(), timeoutMs: opts.timeoutMs ?? 60_000 },
  );
 } finally {
  rmSync(scratch, { recursive: true, force: true });
 }
 for (const event of claudeRateLimitEvents(result.stdout.split("\n"))) {
  return parseClaudeRateLimitEvent(event);
 }
 throw new Error(
  `claude haiku probe emitted no rate_limit_event (exit ${result.code}): ${(result.stderr || result.stdout).trim().slice(-300)}`,
 );
}

/** A one-shot `claude -p` turn: the prompt in, the exit and output back (tests inject a fake). */
export type ClaudeOneShot = (prompt: string, opts: { model: string; timeoutMs: number }) => Promise<RunResult>;

/**
 * One tool-less `claude -p` turn (node #252, the intake drafter). Like the
 * quota probe it runs in a fresh private scratch dir with the worker host env,
 * and it loads no user settings or hooks, no MCP servers, no skills and no
 * tools: the turn can only answer in text, which the caller parses and never
 * runs. `--output-format json` wraps that text in a result envelope.
 */
export async function claudeOneShot(prompt: string, opts: { model: string; timeoutMs: number }): Promise<RunResult> {
 const scratch = mkdtempSync(join(tmpdir(), "ranger-oneshot-"));
 try {
  return await runCmd(
   "claude",
   [
    // The prompt follows -p at once: `--tools` takes a list and would swallow a later positional.
    "-p", prompt,
    "--model", opts.model,
    "--output-format", "json",
    "--tools", "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-session-persistence",
    "--setting-sources", "project",
   ],
   { cwd: scratch, env: workerHostEnv(), timeoutMs: opts.timeoutMs },
  );
 } finally {
  rmSync(scratch, { recursive: true, force: true });
 }
}

// ---- reading persistence ----

/**
 * Persist a fresh reading. A future cap survives lagging uncapped reads
 * (node #45), unless the window carrying that cap demonstrably rolled.
 */
export function persistReading(journal: Journal, reading: QuotaReading): void {
 const prior = journal.getSubstrateReading(reading.substrate);
 let priorUntil = prior === null ? null : activeCappedUntil(prior, reading.readAt);
 if (!reading.capped && priorUntil !== null && prior !== null) {
  const untilMs = Date.parse(priorUntil);
  const cappedWindows = (["five_hour", "seven_day"] as const).filter((kind) => {
   const reset = kind === "five_hour" ? prior.fiveHourResetsAt : prior.sevenDayResetsAt;
   return reset !== null && Date.parse(reset) === untilMs;
  });
  // An unrelated window's later reset cannot release this cap. If both
  // windows match, require both to roll because either could carry it.
  if (cappedWindows.length > 0 && cappedWindows.every((kind) => {
   const reset = reading.windows.find((w) => w.kind === kind)?.resetsAt;
   return reset !== undefined && reset * 1000 > untilMs;
  })) priorUntil = null;
 }
 const fiveHour = reading.windows.find((w) => w.kind === "five_hour");
 const sevenDay = reading.windows.find((w) => w.kind === "seven_day");
 const resets = earliestReset(reading.windows);
 journal.upsertSubstrateReading({
  substrate: reading.substrate,
  readAt: reading.readAt.toISOString(),
  fiveHourUsedPct: fiveHour?.usedPct ?? null,
  sevenDayUsedPct: sevenDay?.usedPct ?? null,
  fiveHourResetsAt: fiveHour?.resetsAt === undefined ? null : epochIso(fiveHour.resetsAt),
  sevenDayResetsAt: sevenDay?.resetsAt === undefined ? null : epochIso(sevenDay.resetsAt),
  resetsAt: resets === null ? null : epochIso(resets),
  capped: reading.capped,
  cappedUntil: reading.cappedUntil !== null ? epochIso(reading.cappedUntil) : priorUntil,
 });
}

function epochIso(seconds: number): string {
 return new Date(seconds * 1000).toISOString();
}

// ---- per-substrate command builders ----

/** The model a worker session runs, as ranger's config pins it (node #60). */
export interface WorkerModel {
 model: string;
 reasoningEffort?: string;
}

/**
 * The model ranger pins for a substrate's worker sessions, from `substrates`
 * in ranger's config.
 */
export function workerModelFor(substrate: SubstrateName, config: RangerConfig): WorkerModel | null {
 switch (substrate) {
  case "claude":
   return { model: config.substrates.claude.model };
  case "codex":
   return { model: config.substrates.codex.model, reasoningEffort: config.substrates.codex.reasoningEffort };
  case "pi":
   return { model: config.substrates.pi.model };
  case "antigravity":
   return { model: config.substrates.antigravity.model };
 }
}

/** "gpt-6.1-sol, high": a worker model as the journal names it. */
export function describeWorkerModel(model: WorkerModel): string {
 return model.reasoningEffort === undefined ? model.model : `${model.model}, ${model.reasoningEffort}`;
}

function linkedWorktrees(gitDir: string): string[] {
 try {
  return readdirSync(join(gitDir, "worktrees"));
 } catch (error) {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
  throw error;
 }
}

function gitWriteRules(gitDir: string): { allow: string[]; deny: string[] } {
 const worktrees = linkedWorktrees(gitDir).map((name) => join("worktrees", name));
 const rules = (paths: string[]) => paths.map((path) => `write_file(${join(gitDir, path)})`);
 return {
  allow: rules(["objects", "refs", "logs", "lfs", "packed-refs", "packed-refs.lock", "packed-refs.new", ...worktrees]),
  deny: rules([
   ...["hooks", "config", "config.worktree", "commondir", "modules"],
   ...worktrees.flatMap((worktree) => [join(worktree, "commondir"), join(worktree, "config.worktree")]),
  ]),
 };
}

function antigravitySettings(readDirs: string[], gitDir: string | undefined): string[] {
 if (readDirs.length === 0 && gitDir === undefined) return [];
 const git = gitDir === undefined ? { allow: [], deny: [] } : gitWriteRules(gitDir);
 const allow = [...(gitDir === undefined ? [] : ["read_file(.git)", `read_file(${gitDir})`]), ...git.allow, ...readDirs.map((dir) => `read_file(${expandHome(dir)})`)];
 return ["--settings", JSON.stringify({ permissions: { allow, deny: git.deny } })];
}

export function codexModelArgs(config: Pick<RangerConfig, "substrates">): string[] {
 return ["--model", config.substrates.codex.model, "-c", `model_reasoning_effort="${config.substrates.codex.reasoningEffort}"`];
}

/**
 * The worker command + leading args for a substrate; the caller appends the
 * prompt as the final arg. Claude and Pi take sage's headless flags (sage
 * src/substrate/{claude,pi}.ts). Codex does not: sage only reviews, and a bare
 * `codex exec` runs in Codex's read-only sandbox, where a build session cannot
 * write. A worker gets `--sandbox workspace-write` (its cwd, the worktree) plus
 * the canonical clone's `.git` via `--add-dir`. `--add-dir` adds a writable
 * root, but Codex's seatbelt still denies every write under a `.git` path, so
 * it never lets a worktree commit into the common git dir. Ranger therefore
 * sets the approval mode itself: `approval_policy="on-request"` with
 * `approvals_reviewer="auto_review"` reruns a blocked command, such as the
 * commit, outside the sandbox after an automatic review. Without it a worker
 * commits only where the principal's ~/.codex/config.toml happens to set the
 * same (#457). Its model and
 * reasoning effort come from ranger's config (node #60), never the
 * principal's own Codex defaults; the config schema admits only plain names
 * and the effort enum, so the `-c` override stays a literal TOML string.
 */
export function workerCommandFor(
 substrate: SubstrateName,
 config: RangerConfig,
 opts: { writableGitDir?: string; claudeSession?: ClaudeSession } = {},
): string[] {
 switch (substrate) {
  case "claude": {
   const session = opts.claudeSession;
   return [
    "claude", "-p", "--model", config.substrates.claude.model, "--output-format", "stream-json", "--verbose",
    ...(session?.skillsDir === undefined ? [] : ["--add-dir", expandHome(session.skillsDir)]),
    ...(session === undefined ? [] : ["--setting-sources", "project", "--settings", expandHome(session.settings)]),
   ];
  }
  case "codex":
   return [
    "codex",
    "exec",
    "--sandbox",
    "workspace-write",
    "-c",
    'approval_policy="on-request"',
    "-c",
    'approvals_reviewer="auto_review"',
    ...(opts.writableGitDir !== undefined ? ["--add-dir", opts.writableGitDir] : []),
    ...codexModelArgs(config),
   ];
  case "pi":
   return ["pi", "-p", "--provider", config.substrates.pi.provider, "--model", config.substrates.pi.model];
  case "antigravity":
   return [
    "agy", "--output-format", "stream-json", "--sandbox", "--mode", "auto",
    ...antigravitySettings(config.substrates.antigravity.readDirs, opts.writableGitDir),
    "--model", config.substrates.antigravity.model,
    "-p",
   ];
 }
}

/** How a worker run's output is read on its substrate. */
export interface WorkerOutput {
 /** Run options the substrate's output needs (stream filtering). */
 runOptions: Pick<RunOptions, "keepStdoutLine">;
 /**
  * The run as the worker log carries it, plus the stream lines the
  * substrate's quota and cap signals are read from (none for plain output).
  * Caches any quota reading the stream carries.
  */
 read(raw: RunResult, journal: Journal): { result: RunResult; lines?: string[] };
}

const PLAIN_OUTPUT: WorkerOutput = { runOptions: {}, read: (raw) => ({ result: raw }) };

/**
 * A Claude worker streams JSON, kept to its signal lines as it runs: its
 * rate_limit_events are the current reading and its cap signal, and its
 * result event is the summary. A run that crashes before the result event
 * logs its unfiltered stdout tail and stderr instead.
 */
const CLAUDE_STREAM_OUTPUT: WorkerOutput = {
 runOptions: { keepStdoutLine: isClaudeSignalLine },
 read(raw, journal) {
  const lines = raw.stdout.split("\n");
  cacheClaudeRateLimitEvents(lines, journal);
  let rejected: string | null = null;
  for (const line of lines) {
   try {
    const value: unknown = JSON.parse(line);
    if (value !== null && typeof value === "object" && "type" in value && value.type === "result" && "is_error" in value && value.is_error === true) {
     rejected = "subtype" in value && typeof value.subtype === "string" ? value.subtype : "error result";
    }
   } catch { continue; }
  }
  return {
   result: { ...raw, ...(rejected === null ? {} : { code: raw.code === 0 ? 1 : raw.code, outcome: { kind: "unknown" as const, operation: "model-protocol", evidence: `Claude rejected its result: ${rejected}`, action: "inspect the model protocol result before resuming" } }), stdout: extractClaudeResultText(lines, raw.stdoutTail ?? raw.stdout) },
   lines,
  };
 },
};

const AntigravityResultSchema = z.object({
 event: z.literal("result"),
 result: z.object({
  status: z.string(),
  response: z.string().default(""),
  error: z.string().optional(),
  finished_reason: z.string().optional(),
  denied_actions: z.array(z.object({ action: z.string() }).passthrough()).nullish(),
 }),
});

function antigravityFailure(final: z.infer<typeof AntigravityResultSchema>["result"] | undefined, refused: string[]): string | null {
 if (final === undefined) return "no final result";
 if (final.status !== "SUCCESS" || final.finished_reason !== undefined) return final.error ?? final.finished_reason ?? final.status;
 if (final.response.trim() !== "") return null;
 const cause = refused.length === 0 ? "" : ` after a refused ${refused.join(", ")}`;
 return `it ended without a response${cause}`;
}

const ANTIGRAVITY_STREAM_OUTPUT: WorkerOutput = {
 runOptions: { keepStdoutLine: (line) => line.includes('"event":"result"') },
 read(raw) {
  const final = raw.stdout.split("\n").flatMap((line) => {
   const record = AntigravityResultSchema.safeParse(tryParseJson(line));
   return record.success ? [record.data.result] : [];
  }).at(-1);
  const refused = (final?.denied_actions ?? []).map((denied) => denied.action);
  const rejected = antigravityFailure(final, refused);
  const stdout = [
   final?.response ?? raw.stdoutTail ?? raw.stdout,
   ...(refused.length === 0 ? [] : [`Antigravity refused: ${refused.join(", ")}`]),
  ].join("\n");
  if (rejected === null) return { result: { ...raw, stdout } };
  const evidence = `Antigravity did not finish: ${rejected}`;
  return {
   result: {
    ...raw,
    stdout,
    stderr: [raw.stderr, evidence].filter((text) => text !== "").join("\n"),
    code: raw.code === 0 ? 1 : raw.code,
    ...(raw.code === 0 ? { outcome: { kind: "unknown" as const, operation: "model-protocol", evidence, action: "inspect the worker log before resuming" } } : {}),
   },
  };
 },
};

/** A node worker's command: the only caller that takes `substrates.claude.session`, so a job never inherits a workers' skill set. The map's own session wins over it. */
export function nodeWorkerCommandFor(substrate: SubstrateName, config: RangerConfig, writableGitDir: string, mapSession?: ClaudeSession): string[] {
 const claudeSession = mapSession ?? config.substrates.claude.session;
 return workerCommandFor(substrate, config, { writableGitDir, ...(claudeSession === undefined ? {} : { claudeSession }) });
}

/** The output reader for a substrate; an unlabelled run is plain text. */
export function workerOutputFor(substrate: SubstrateName | undefined): WorkerOutput {
 if (substrate === "antigravity") return ANTIGRAVITY_STREAM_OUTPUT;
 return substrate === "claude" ? CLAUDE_STREAM_OUTPUT : PLAIN_OUTPUT;
}

// ---- refresh ----

function readerFor(substrate: SubstrateName, readers: SubstrateReaders | undefined): () => Promise<QuotaReading> {
 if (substrate === "pi") {
  if (readers !== undefined) return readers.pi ?? (() => Promise.reject(new Error("no Pi credit reader injected")));
  return () => readOpenRouterCredit(process.env.OPENROUTER_API_KEY);
 }
 if (substrate === "antigravity") {
  if (readers !== undefined) return readers.antigravity ?? (() => Promise.reject(new Error("no Antigravity quota reader injected")));
  return () => readAntigravityQuota();
 }
 return substrate === "codex"
  ? (readers?.codex ?? (() => readCodexQuota()))
  : (readers?.claude ?? (() => probeClaudeQuota()));
}

/**
 * Refresh a strong substrate's reading when it is missing or stale. A failed
 * read persists nothing: the stale or missing reading stays, and selection
 * treats it as ineligible (fail closed).
 */
export async function ensureFreshReading(
 substrate: SubstrateName,
 journal: Journal,
 config: SubstrateConfig,
 now: Date,
 readers?: SubstrateReaders,
): Promise<void> {
 const existing = journal.getSubstrateReading(substrate);
 if (existing !== null && isFresh(existing, config, now)) return;
 try {
  persistReading(journal, await readerFor(substrate, readers)());
 } catch {
  // fail closed: see above
 }
}

/** The substrates a build selection refreshes: those `substrates.builds` allows, and Pi's credit only when Pi runs on OpenRouter, the provider that credit measures. */
export function buildQuotaSubstrates(config: RangerConfig): SubstrateName[] {
 return buildSubstrates(config.substrates).filter((name) => name !== "pi" || config.substrates.pi.provider === "openrouter");
}

/** Refresh `substrates` (by default the strong two) concurrently, then return their readings and no others. */
export async function freshReadings(
 journal: Journal,
 config: SubstrateConfig,
 now: Date,
 readers?: SubstrateReaders,
 substrates: SubstrateName[] = STRONG_SUBSTRATES,
): Promise<SubstrateReading[]> {
 await Promise.all(
  substrates.map((name) => ensureFreshReading(name, journal, config, now, readers)),
 );
 return journal.listSubstrateReadings().filter((reading) => substrates.includes(reading.substrate));
}

/**
 * Refresh the readings, leave out the substrates capped earlier in this run,
 * and pick with `pick` (selectForBuild, or selectForReview for a head).
 * `chosenOn` describes every reading the choice was made on.
 */
export async function selectSubstrate<T extends SubstrateName | null>(
 journal: Journal,
 opts: {
  config: SubstrateConfig;
  excluded: ReadonlySet<SubstrateName>;
  readers: SubstrateReaders | undefined;
  pick: (input: SelectionInput) => T;
  refresh?: SubstrateName[];
 },
): Promise<{ substrate: T; chosenOn: string }> {
 const { config, excluded, readers, pick } = opts;
 const now = new Date();
 const readings = await freshReadings(journal, config, now, readers, opts.refresh);
 const selectable = readings.filter((r) => !excluded.has(r.substrate));
 return {
  substrate: pick({ readings: selectable, now, config, recentBuilds: journal.buildCountsSince(new Date(now.getTime() - BUILD_SHARE_WINDOW_MS)) }),
  chosenOn: describeReadings(readings, now, config),
 };
}

// ---- mid-session cap detection ----

export interface CapSignal {
 substrate: SubstrateName;
 resetsAt: number | null;
 /** Set when the provider had no capacity for the model, not when the quota ran out. */
 reason?: "capacity";
}

/**
 * Codex's own refusal when the provider has no capacity for the pinned model
 * (2026-10-13: cortex #2558's build ended on it, and ranger failed the node).
 * It is short-lived and says nothing about the node, so it is a cap with a
 * short window, and the run resumes on the next eligible substrate.
 */
const CODEX_CAPACITY = /^ERROR: Selected model is at capacity\b/;
export const CODEX_CAPACITY_COOLDOWN_MS = 15 * 60_000;

/**
 * The one cap ranger reads from a run's text, so it reads only where codex
 * alone writes: the last line of a failed run's stderr transcript, or the
 * line before codex's closing `tokens used` / count trailer. A worker's tool
 * output also lands in that transcript, but never after codex's own final
 * error, and only a run codex itself failed is asked (the caller's exit
 * check). A spoof gains a 15-minute cap on codex and a resume elsewhere.
 */
export function detectCodexCapacity(stderr: string, now: Date): CapSignal | null {
 const lines = stderr.split("\n").map((line) => line.trimEnd()).filter((line) => line.length > 0);
 let end = lines.length;
 if (end >= 2 && lines[end - 2] === "tokens used" && /^[\d',.\s]+$/.test(lines[end - 1])) end -= 2;
 const last = lines[end - 1];
 if (last === undefined || !CODEX_CAPACITY.test(last)) return null;
 return { substrate: "codex", resetsAt: Math.floor((now.getTime() + CODEX_CAPACITY_COOLDOWN_MS) / 1000), reason: "capacity" };
}

/** A Claude stream's own cap signal: a rate_limit_event with a capped status (see isClaudeCappedStatus). */
export function detectClaudeCap(lines: string[]): CapSignal | null {
 for (const event of claudeRateLimitEvents(lines)) {
  if (isClaudeCappedStatus(event.rate_limit_info.status)) {
   const reading = parseClaudeRateLimitEvent(event);
   return { substrate: "claude", resetsAt: reading.cappedUntil };
  }
 }
 return null;
}

/**
 * After a failed run or review: was it the substrate's limit? Only the
 * substrate's own structured signal answers — the Claude stream's
 * rate_limit_event, else a fresh quota read (Codex `rateLimitReachedType` /
 * `ordinaryUsageAllowed`, the Claude probe's status). Never the run's text,
 * which carries worker- and repo-controlled output, with one bounded
 * exception: codex's own model-capacity refusal at the end of its stderr
 * (`detectCodexCapacity`), asked when the quota read finds no cap. The fresh
 * reading is persisted either way.
 */
export async function confirmCap(
 substrate: SubstrateName,
 journal: Journal,
 opts: { lines?: string[]; stderr?: string; readers?: SubstrateReaders; now?: Date },
): Promise<CapSignal | null> {
 if (substrate === "pi") return null;
 if (substrate === "claude" && opts.lines !== undefined) {
  const cap = detectClaudeCap(opts.lines);
  if (cap !== null) return cap;
 }
 const capacity = (): CapSignal | null =>
  substrate === "codex" && opts.stderr !== undefined ? detectCodexCapacity(opts.stderr, opts.now ?? new Date()) : null;
 let reading: QuotaReading;
 try {
  reading = await readerFor(substrate, opts.readers)();
 } catch {
  return capacity(); // no quota signal: only codex's own refusal makes it a cap
 }
 persistReading(journal, reading);
 return reading.capped ? { substrate, resetsAt: reading.cappedUntil } : capacity();
}

/** Fallback cap window when the substrate reported no reset time. */
const DEFAULT_CAP_MS = 30 * 60_000;

/** Mark a substrate capped until its reported reset (or 30 minutes). */
export function markSubstrateCapped(
 journal: Journal,
 substrate: SubstrateName,
 resetsAt: number | null,
 now: Date,
): void {
 const reading = journal.getSubstrateReading(substrate);
 const until =
  resetsAt !== null && resetsAt * 1000 > now.getTime()
   ? epochIso(resetsAt)
   : new Date(now.getTime() + DEFAULT_CAP_MS).toISOString();
 journal.upsertSubstrateReading({
  substrate,
  readAt: reading?.readAt ?? now.toISOString(),
  fiveHourUsedPct: reading?.fiveHourUsedPct ?? null,
  sevenDayUsedPct: reading?.sevenDayUsedPct ?? null,
  fiveHourResetsAt: reading?.fiveHourResetsAt ?? null,
  sevenDayResetsAt: reading?.sevenDayResetsAt ?? null,
  resetsAt: reading?.resetsAt ?? until,
  capped: true,
  cappedUntil: until,
 });
}

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { IMPLEMENT_LANES, JOB_LANES } from "./lanes.ts";
import { defaultJournalPath, journalPathOverride, liveJournalDir } from "./journal-guard.ts";
import { isAbsolute, join, resolve } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { parseForgeRef, repoIdentity, validReadTokenPrefix } from "./forge-ref.ts";
import { workerEnvPasses } from "./untrusted-env.ts";
import { HOST_PATTERN, HOST_SESSIONS } from "./remote-job.ts";
import { DEFAULT_SAGE_LENS_TIMEOUT_SEC, SAGE_REVIEW_WAIT_MS } from "./sage-timeout.ts";
import { PARSER_SUBSTRATE_NAMES, REVIEW_SUBSTRATE_NAMES, SUBSTRATE_NAMES } from "./store/schema.ts";
import { GitHubApiBaseUrlSchema } from "./github-api-base.ts";
export { REPO_PATTERN } from "./forge-ref.ts";

/**
 * ranger.yaml — per-run ranger configuration.
 *
 * Scout (node #12) reads the maps registry + read-only token mapping. The
 * walker (node #13) adds the walk-mode registry, the write credential mapping,
 * the bot identity, the principal-refusal gate, and the journal/worker budget.
 * Schema is provisional pending the walk-mode node (#6) and this node (#13).
 */

/** Three-tier walk mode (node #9, closed): machine-readable build authority. */
export const WALK_MODES = ["none", "research-only", "full"] as const;
export type WalkMode = (typeof WALK_MODES)[number];

const WalkModeSchema = z.enum(WALK_MODES).default("none");

/**
 * Per-map Discord escalation surface (design §5, node #7 closed): one channel
 * per run, decided individually per walk — never a global #ranger.
 * `tokenEnv` is an env var name holding the bot token (never inline);
 * `channelId` is the snowflake of the configured channel.
 */
const DiscordSchema = z.object({
 /** Env var name holding the Discord bot token (never inline). */
 tokenEnv: z.string().min(1),
 /** Discord channel snowflake for this run's escalation surface. */
 channelId: z.string().regex(/^\d+$/, "channelId must be a Discord snowflake"),
});

/** Keep bare GitHub arguments and qualified GitLab strings alongside their typed identity. */
const ValidRepoString = z.string().superRefine((repo, ctx) => {
 try {
  parseForgeRef(repo);
 }
 catch (error) {
  ctx.addIssue({ code: z.ZodIssueCode.custom, message: (error as Error).message });
 }
});
const RepoSchema = ValidRepoString.transform(repo => {
 const forgeRef = parseForgeRef(repo);
 return { repo: repoIdentity(forgeRef), forgeRef };
});

const absolutePath = z.string().min(1).refine(p => isAbsolute(expandHome(p)), "an absolute path (or ~/…)");

const ClaudeSessionSchema = z.object({
 settings: absolutePath,
 skillsDir: absolutePath.optional(),
}).strict();

export type ClaudeSession = z.infer<typeof ClaudeSessionSchema>;

const MapSchema = z.object({
 planning: z.object({
  file: z.string().refine(p => isAbsolute(p)),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
 }).strict().optional(),
 reachable: z.string().url().optional(),
 /** Bare GitHub or forge-qualified ref — the repo whose issues hold the work graph. */
 repo: RepoSchema,
 /** Root node id of the orienteer map (the `orienteer:map` issue). */
 root: z
  .union([z.number().int().positive(), z.string().regex(/^\d+$/)])
  .transform(Number),
 /** Walk mode (node #9): what ranger may autonomously do on this map. */
 walk: WalkModeSchema,
 /** Machine-resource lane; defaults to visual with commands.probe, headless otherwise. */
 lane: z.enum(IMPLEMENT_LANES).optional(),
 /** Explicit operator opt-in; private paths are never sent to a coding worker. */
 testBackend: z.object({
  kind: z.enum(["ssh", "shadow"]),
  configFile: z.string().min(1).refine(isAbsolute),
  stateRoot: z.string().min(1).refine(isAbsolute),
  profileId: z.string().max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  lockFile: z.string().max(255).regex(/^[a-zA-Z0-9_.-]+$/).refine(p => p !== "." && p !== ".."),
  deadlineSeconds: z.number().int().min(1).max(900).default(660),
  reportRoot: z.string().min(1).refine(isAbsolute).optional(),
 }).strict().refine(s => s.kind !== "shadow" || s.reportRoot !== undefined, { message: "Shadow requires a private reportRoot" }).optional(),
 workerBackend: z.object({
  kind: z.enum(["container", "ssh"]),
  pool: z.literal(true).optional(),
  configFile: z.string().min(1).refine(isAbsolute),
  stateRoot: z.string().min(1).refine(isAbsolute),
 }).strict().optional(),
 /** Optional per-run Discord escalation surface (node #7). */
 discord: DiscordSchema.optional(),
 /**
  * Canonical checkout dir for this repo (design §4: probes run where the
  * registry says — the canonical checkout, not the worktree). Defaults to
  * `<state.canonicalRoot>/<repo>`.
  */
 canonical: z.string().optional(),
 /**
  * Implement-lane commands (design §4, #23). The supervisor runs them in the
  * worktree under the worker's env (no machine credential): they execute
  * worker-written code. `test` is required before a `walk: full` map's
  * implement node can be claimed.
  */
 commands: z
  .object({
   /** Dependency install, run once per worktree before the worker (e.g. `bun install`). */
   install: z.string().min(1).optional(),
   /** The repo's test command; must exit 0 before ranger pushes (e.g. `bun test tests/`). */
   test: z.string().min(1).optional(),
   /**
    * A slower verification tier (e.g. browser probes) run once on the final,
    * sage-clean head before the PR is marked ready. A passing run is recorded
    * on the PR and gates the merge card. `{node}` is replaced with the
    * numeric node id — the only substitution, so no tracker text reaches it.
    */
   probe: z.string().min(1).optional(),
   /**
    * Optional retry for a failed probe run: only the probes that failed run
    * again, instead of the whole suite (2026-10-04: a load-induced crash in one
    * probe cost a 25-minute rerun). `{failed}` becomes the comma-separated
    * probe files from the run's `FAILED: a · b` line, each checked against a
    * plain file-name pattern; `{node}` as in `probe`. Without it, or when the
    * first run names no failures (a timeout or a crash of the runner), the
    * retry is the whole `probe` command.
    */
   probeRetry: z.string().min(1).optional(),
   probeSelect: z.string().min(1).refine((s) => s.includes("{probed}"), { message: "probeSelect must name the probed head as {probed}" }).optional(),
   /** Needs-eye evidence only: {label}, {out}, {origin}; never a merge gate. */
   views: z.string().min(1).optional(),
   /** Start a dev server for captures; {port} is a ranger-selected free port. */
   viewsServe: z.string().min(1).optional(),
   /** Compare captured runs; {out}, {a}, {b}. */
   viewsDiff: z.string().min(1).optional(),
   viewsIgnore: z.array(z.string().min(1)).min(1).optional(),
   deploy: z.string().min(1).optional(),
   deployTimeoutMin: z.number().int().positive().default(15),
   release: z.string().min(1).optional(),
   /** Wall clock for one probe run, minutes. */
   probeTimeoutMin: z.number().int().positive().default(30),
   /**
    * Wall clock for one supervisor test run (`test`), minutes. A suite that
    * runs past it is killed, retried once, and then reads as a failed run. Soma's suite
    * took 20 min 21 s with no other suite running (2026-10-15, soma #908): its
    * tests stage the runtime about 345 times, and file creation and deletion
    * are slow on this host. That is its steady duration, not transient load.
    */
   testTimeoutMin: z.number().int().positive().default(20),
  })
  .default({}),
 /**
  * Optional node allowlist: when set, the walker claims only these node ids
  * on this map. A first live run uses it to walk one acceptance node without
  * the rest of the `auto` frontier coming along.
  */
 nodes: z
  .array(z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]))
  .transform((ids) => ids.map(String))
  .optional(),
 /**
  * Node ids the walker never takes on this map, even when they route as
  * walkable — the inverse of `nodes`, for a map walked in full except a few
  * nodes that need the principal (e.g. work judged by ear, or a probe that
  * needs re-charting).
  */
 skip: z
  .array(z.union([z.number().int().positive(), z.string().regex(/^\d+$/)]))
  .transform((ids) => ids.map(String))
  .default([]),
 /**
  * Ranger squash-merges a gate-passed PR itself (principal, 2026-10-03),
  * except for nodes labelled `ranger:needs-eye`, which keep the one-tap
  * merge card. Off by default: the merge card is the default authority.
  */
 autoMerge: z.boolean().default(false),
 advisoryChecks: z.array(z.string().min(1)).default([]),
 /** The branch PRs target and probes resolve `atRef` against. */
 base: z.string().min(1).default("main"),
 /**
  * The principal's own checkout of this repo (#37). `ranger serve` opens an
  * interactive grilling session there. A path inside `state.canonicalRoot`
  * or this map's `canonical` — the machine account's clones — is refused by
  * `servedMaps` and the dashboard says why. Unset means no session.
  */
 localCheckout: z.string().optional(),
 claudeSession: ClaudeSessionSchema.optional(),
}).transform(({ repo, ...map }) => ({ ...map, ...repo })).superRefine((map, ctx) => {
 if (map.forgeRef.forge !== "github" && map.planning) {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["planning"], message: "planning requires GitHub work identities" });
 }
 if (map.forgeRef.forge !== "github" && map.advisoryChecks.length > 0) {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["advisoryChecks"], message: "advisoryChecks is GitHub-only; remove it from this map" });
 }
});

/**
 * A map `ranger serve` shows and nothing else reads (#37): no walk, no scout
 * report, no escalation cards. Roots that ranger walks belong in `maps`, not here.
 */
const ServeMapSchema = z.object({
 repo: RepoSchema,
 root: z
  .union([z.number().int().positive(), z.string().regex(/^\d+$/)])
  .transform(Number),
 localCheckout: z.string().optional(),
}).transform(({ repo, ...map }) => ({ ...map, ...repo }));

/** `ranger serve` (#37): the local dashboard. */
const ServeSchema = z.object({
 /** Bound on 127.0.0.1 only. */
 port: z.number().int().min(1024).max(65535).default(7311),
 /**
  * Seconds between the dashboard's own GitHub reads — serve-only maps and
  * in-flight titles, one at a time. Registered maps come from the tick's
  * cache and cost nothing here. The PATs are the principal's (`budget.ts`).
  */
 refreshSec: z.number().int().min(300).default(900),
 extraMaps: z.array(ServeMapSchema).default([]),
});

/** A credential env var name. Refused when workerHostEnv would pass it to
 *  untrusted worker code (e.g. SOMA_*, GIT_*): naming a token there would hand
 *  it to every worker session. */
const credentialEnvName = z.string().min(1).refine(name => !workerEnvPasses(name),
 name => ({ message: `credential env var ${name} would be inherited by worker sessions; use a RANGER_* name` }));

const AbsolutePath = z.string().min(1).refine(isAbsolute, "an absolute path");

const GitHubAppInstallations = z.record(
 z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, "a GitHub owner login"),
 z.number().int().positive(),
).refine(installations => Object.keys(installations).length > 0, "at least one installation");

const SageAppSchema = z.object({
 appId: z.number().int().positive(),
 privateKeyFile: AbsolutePath,
 installations: GitHubAppInstallations.refine(installations => {
  const owners = Object.keys(installations);
  return new Set(owners.map(owner => owner.toLowerCase())).size === owners.length;
 }, "installation owners must be unique"),
}).strict();

const AuthSchema = z.object({
 sageApp: SageAppSchema.optional(),
 /**
  * Repo-prefix → env var name holding a read-only PAT. Bare keys match only
  * GitHub. GitLab requires gitlab:host/path prefixes, matched longest-first.
  * Tokens are NEVER inlined
  * here — only the env var name that holds them. (Node #8 token gate.)
  */
 readOnlyTokens: z.record(z.string().refine(validReadTokenPrefix, "expected a bare GitHub prefix or forge:host/path prefix"), credentialEnvName).default({}),
 /** GitHub fallback only; GitLab always requires an explicit qualified mapping. */
 defaultTokenEnv: credentialEnvName.optional(),
 /**
  * Repo-prefix → env var name holding the machine-account WRITE credential
  * (classic `repo`-scoped PAT — node #11). Longest-prefix match, same shape as
  * readOnlyTokens. Graph-mutating ticks refuse to run without one.
  */
 writeTokens: z.record(z.string().refine(validReadTokenPrefix, "expected a bare GitHub prefix or forge:host/path prefix"), credentialEnvName).default({}),
 /** GitHub fallback only; GitLab requires a qualified mapping. */
 defaultWriteTokenEnv: credentialEnvName.optional(),
});

/**
 * The machine account (design §2). `identity` is the login ranger labels
 * GitHub claims/closes with (`soma graph ... --identity <login>`); it defaults
 * to the login resolved from the write token. GitLab always resolves its
 * host's project bot from the credential. Graph-mutating ticks refuse when the
 * resolved identity equals the principal's login.
 */
const BotSchema = z.object({
 /** GitHub machine-account login (e.g. `ivy-agent`). Optional token identity pin. */
 identity: z.string().optional(),
});

const PrincipalSchema = z.object({
 /** Scalar means GitHub; host maps are forge:host → login. Missing host policy refuses writes. */
 login: z.union([
  z.string().min(1),
  z.record(z.string().refine(key => {
   try {
    const ref = parseForgeRef(`${key}/group/project`);
    return key === `${ref.forge}:${ref.host}`;
   } catch { return false; }
  }, "expected forge:host"), z.string().min(1)),
 ]).default("jcfischer"),
 /** Discord user id the intake gate reads the principal's own messages with.
  *  Ignored by escalation cards since Vigil texts overdue nodes (soma#787 Q42):
  *  no ranger card or digest pings anyone, whatever this holds. */
 discordId: z.string().optional(),
});

const StateSchema = z.object({
 /** Migration-only: original roots for ambiguous or deregistered legacy repos; remove after cutover. */
 legacyMapRoots: z.record(ValidRepoString.transform(repo => repoIdentity(parseForgeRef(repo))),
  z.number().int().positive()).default({}),
 /**
  * SQLite journal path (design §8): the live ~/.config/ranger/state.sqlite,
  * except under test, where an unset path is a fresh temp file (node #66).
  * RANGER_JOURNAL_PATH overrides it (see loadConfig).
  */
 journalPath: z.string().default(() => defaultJournalPath()),
 /** Root under which each walked repo's canonical checkout lives. */
 canonicalRoot: z.string().default("~/work/ranger-repos"),
});

const WorkersSchema = z.object({
 /**
  * Daily worker-spawn cap (design §7): opt-in. Unset means no cap
  * (principal, 2026-10-14: the substrate quota gates bound spend, and the
  * cap held 30 claims a day back on a host that had room). Infinity is the
  * no-cap value, so a parsed config written back as YAML (`.inf`) reloads.
  */
 spawnCapPerDay: z.number().positive()
  .refine((v) => Number.isInteger(v) || v === Number.POSITIVE_INFINITY, "an integer, or .inf for no cap")
  .default(Number.POSITIVE_INFINITY),
 /**
  * The 1-minute load at which the host counts as busy: claims, queued
  * resumes and supervisor test runs wait while the load is at or above it.
  * Default: the core count.
  */
 busyLoad: z.number().positive().optional(),
 /**
  * The busy load per implement lane (node #312), shaped like `laneSlots`:
  * `{ headless: 30 }` lets headless work start at a load the visual lane's
  * probes wait at. A lane with no entry reads `busyLoad`. Strict, so a
  * misspelt lane is refused rather than silently ignored.
  */
 laneBusyLoad: z.object({
  visual: z.number().positive().optional(),
  headless: z.number().positive().optional(),
 }).strict().optional(),
 /** Concurrent implement workers per resource lane, across all maps (default one each). */
 laneSlots: z.object({
  visual: z.number().int().positive().default(1),
  headless: z.number().int().positive().default(1),
 }).default({}),
 jobSlots: z.object({
  visual: z.number().int().positive().default(1),
  headless: z.number().int().positive().default(1),
 }).default({}),
 /** Hard wall-clock kill per worker, minutes (design §4 NodeBudget). */
 wallClockMin: z.number().int().positive().default(90),
 /** Respawn attempts before a crashed worker is parked (design §7). */
 maxAttempts: z.number().int().positive().default(2),
 /** Automatic infrastructure-probe requeues per node/head; zero disables them. */
 probeRequeues: z.number().int().nonnegative().default(2),
 /** Consecutive worker failures that trip the dead-man switch (design §7). */
 deadmanThreshold: z.number().int().positive().default(3),
 /**
  * Sage reviews per implement-lane PR before ranger parks and escalates
  * (design §4: "cap 2 round-trips then park + escalate" — a third round
  * signals a decision is needed, not another patch).
  */
 reviewRounds: z.number().int().positive().default(2),
 sageLensTimeoutSec: z.number().int().positive().default(DEFAULT_SAGE_LENS_TIMEOUT_SEC),
 /**
  * How many commits an implement PR's branch may trail origin/<base> before
  * the review loop merges the base in, ahead of any review or probe run
  * (ranger issue #231: seelite #769 ran 100 probes on a head 39 commits
  * behind, and reds main had already fixed parked it again). The merge is
  * a base merge pass, and the next sage round reviews the merged branch.
  */
 maxBehindBase: z.number().int().nonnegative().default(20),
 /**
  * Minutes a ready PR's head may sit with no check run at all before the
  * merge desk sends it back for a base merge pass, whose push starts CI
  * (2026-10-13: reflex #43's head predated the repo's CI workflow, and the
  * gate waited on "no check runs on the head yet" with nothing to start one).
  */
 noCiGraceMin: z.number().int().positive().default(30),
 /**
  * CPU priority for everything ranger runs except the browser probes: worker
  * sessions, install and test commands, sage reviews (`nice -n`; 0 = none).
  * The probes are timing-sensitive and keep normal priority (2026-10-05: load
  * reached 118 on 10 cores while tests, sessions and reviews shared the host
  * with a probe run, and the probes timed out and failed).
  */
 niceness: z.number().int().min(0).max(19).default(10),
});

const PiSubstrateSchema = z.object({
 reachable: z.string().url().optional(),
 provider: z.string().min(1).default("spark"),
 model: z.string().min(1).default("longctx-think"),
 reviewEvery: z.number().int().min(0).default(0),
});

/** Plain model names only: nothing shell- or TOML-like reaches the argv. */
const MODEL_NAME = /^[A-Za-z0-9._-]+$/;

/**
 * The model ranger's Codex sessions run (node #60): pinned here rather than
 * inherited from the principal's own ~/.codex/config.toml.
 */
const CodexSubstrateSchema = z.object({
 reachable: z.string().url().optional(),
 model: z.string().regex(MODEL_NAME, "a plain model name ([A-Za-z0-9._-])").default("gpt-6.1-sol"),
 reasoningEffort: z.enum(["low", "medium", "high"]).default("high"),
});

const ClaudeSubstrateSchema = z.object({
 reachable: z.string().url().optional(),
 model: z.string().regex(MODEL_NAME, "a plain model name ([A-Za-z0-9._-])").default("claude-sonnet-5-5"),
 session: ClaudeSessionSchema.optional(),
});

const AntigravitySubstrateSchema = z.object({
 reachable: z.string().url().optional(),
 model: z.string().regex(/^gemini-[A-Za-z0-9._-]+$/, "a Gemini model slug from `agy models`").default("gemini-4-carbon-high"),
 readDirs: z.array(z.string().min(1).refine(p => isAbsolute(expandHome(p)), "an absolute path (or ~/…)")).default([]).describe(
  "Folders a session may read besides its own, such as the real folder behind symlinked skills.",
 ),
});

export const SubstratesSchema = z.object({
 /** 5-hour reserve at window start: eligible below this, rising toward 100% at reset (default 70). */
 fiveHourMaxUsedPct: z.number().min(0).max(100).default(70),
 /** 7-day reserve at window start: eligible below this, rising toward 100% at reset (default 80). */
 sevenDayMaxUsedPct: z.number().min(0).max(100).default(80),
 /** Claude probe reading max age, minutes (default 15). */
 claudeProbeMaxAgeMin: z.number().int().positive().default(15),
 /** Codex reading max age, minutes (default 5). */
 codexReadMaxAgeMin: z.number().int().positive().default(5),
 builds: z.array(z.enum(SUBSTRATE_NAMES)).min(1).optional().describe(
  "Substrates node builds and fix passes may run on (absent: claude, codex and pi; antigravity only when listed). Without pi, a build with no eligible Claude or Codex quota waits for it instead of falling back to Pi. A job's own substrates list still runs Pi.",
 ),
 reviews: z.array(z.enum(REVIEW_SUBSTRATE_NAMES)).min(1).optional().describe(
  "Substrates Sage reviews may run on (absent: claude and codex). antigravity needs a Sage release that has it.",
 ),
 claude: ClaudeSubstrateSchema.default({}),
 /** Codex substrate configuration: the model and reasoning effort a worker runs. */
 codex: CodexSubstrateSchema.default({}),
 antigravity: AntigravitySubstrateSchema.default({}),
 /** Pi substrate configuration. */
 pi: PiSubstrateSchema.default({}),
});

/**
 * The GitHub budget (src/budget.ts). Ranger's read-only PATs draw on the
 * principal's own GraphQL allowance, so ranger yields well before it is spent.
 */
const BudgetSchema = z.object({
 /** Defer graph reads while fewer GraphQL points than this remain this hour. */
 graphqlFloor: z.number().int().nonnegative().default(1000),
 /** Pause graph reads this long after a secondary (burst) rate-limit refusal, minutes. */
 rateLimitCooldownMin: z.number().int().positive().default(10),
 /**
  * Oldest a cached frontier may be before it is re-read regardless of the
  * repo's issue activity, minutes (src/frontier-cache.ts).
  */
 frontierMaxAgeMin: z.number().int().positive().default(60),
});

/** The ratify phase of the walk tick (node #250, #21 ruling D9). */
const RatifySchema = z.object({
 /**
  * Open proposals whose reactions one tick reads (one paged GitHub read
  * each); the rest wait for the next tick.
  */
 readsPerTick: z.number().int().positive().default(10),
});

/** Human-observation intake (node #252, #21 ruling D12). */
const IntakeSchema = z.object({
 /** The model the drafter's one-shot `claude -p` call runs (default haiku). */
 model: z.string().regex(MODEL_NAME, "a plain model name ([A-Za-z0-9._-])").default("haiku"),
});

const BusSchema = z.object({
 principal: z.string().regex(/^[A-Za-z0-9_-]+$/, "must be a single NATS subject token"),
 stack: z.string().regex(/^[A-Za-z0-9_-]+$/, "must be a single NATS subject token").default("default"),
 url: z.string().url().default("nats://127.0.0.1:4222"),
 creds: z.string().min(1).optional(),
}).superRefine((bus, ctx) => {
 let host: string;
 try { host = new URL(bus.url).hostname; }
 catch { return; } // The url schema already records the validation error.
 if (bus.creds === undefined && !["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["creds"], message: "bus.creds is required for a non-loopback bus.url" });
 }
});

const PrHeadSubmitterSchema = z.object({
 busConfigFile: AbsolutePath,
 signerFile: AbsolutePath,
 stateRoot: AbsolutePath,
 deadlineSeconds: z.number().int().min(1).max(900).default(660),
}).strict();

const CheckReporterSchema = z.object({
 appId: z.number().int().positive(),
 apiBaseUrl: GitHubApiBaseUrlSchema,
 privateKeyFile: AbsolutePath,
 installations: GitHubAppInstallations,
 sshConfigFile: AbsolutePath,
 stateRoot: AbsolutePath,
}).strict();

/**
 * A scheduled job (node #301): a skill ranger runs headless on a resource
 * lane when `ranger job enqueue <name>` queued it (a Reflex fire, through a
 * cortex process spec). A job opens no PR, claims no node and writes no graph.
 */
const StudioJobSchema = z.object({
 dir: z.string().min(1),
 url: z.string().url(),
 localProvider: z.string().min(1),
 localEndpoint: z.string().url(),
 dailyRuns: z.object({ local: z.number().int().nonnegative(), cloud: z.number().int().nonnegative() }),
});

export const JobSchema = z.object({
 reachable: z.string().url().optional(),
 studio: StudioJobSchema.optional(),
 /** The name `ranger job enqueue` takes and the run ledger reports as `ran.ref`. */
 name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "a lowercase name ([a-z0-9-], at most 64)"),
 /** The skill the session runs (`/<skill>` on Claude), or else `command`: a shell command run in `cwd` with no session, failing on any exit but 0. */
 skill: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/, "a plain skill name").optional(),
 command: z.string().min(1).optional(),
 /** Text after the skill invocation; none by default. */
 prompt: z.string().default(""),
 /**
  * The resource lane the run holds: `visual` never runs beside a visual
  * implement session; `none` holds no slot and never waits on a lane.
  */
 lane: z.enum(JOB_LANES),
 /** Wall clock for one run, minutes; past it ranger kills the session and reports `failed`. */
 wallClockMin: z.number().int().positive(),
 /** The session's working directory. */
 cwd: z.string().min(1).refine(p => isAbsolute(expandHome(p)), "an absolute path (or ~/…)"),
 /**
  * Substrates the run may take, picked by quota like a worker session. A
  * skill only one substrate carries pins it here (e.g. `[claude]`); when the
  * quota pick falls outside the list, the run takes the list's first entry.
  */
 substrates: z.array(z.enum(SUBSTRATE_NAMES)).min(1).default(["claude", "codex", "pi"]),
 /**
  * A clean exit that wrote no result to `$RANGER_JOB_RESULT_FILE` fails the
  * run with reason `no result`. For a job whose skill can end cleanly
  * without doing its work (a gate that stops it), so the ledger does not
  * report a day without output as a success.
  */
 requireResult: z.boolean().default(false),
 claudeSession: ClaudeSessionSchema.optional(),
 host: z.string().regex(HOST_PATTERN, "a plain host name").optional(),
 hostSession: z.enum(HOST_SESSIONS).optional(),
 pi: z.object({
  provider: z.string().regex(MODEL_NAME, "a plain provider name"),
  model: z.string().regex(MODEL_NAME, "a plain model name"),
  reachable: z.string().url().optional(),
 }).strict().optional(),
})
 .refine(job => (job.skill === undefined) !== (job.command === undefined), { message: "a job names exactly one of skill or command", path: ["command"] })
 .refine(job => job.command === undefined || (job.studio === undefined && job.host === undefined && job.pi === undefined && job.claudeSession === undefined && job.prompt === ""),
  { message: "a command job runs here without a session: no studio, host, pi, claudeSession or prompt", path: ["command"] })
 .refine(job => job.pi === undefined || (job.substrates.length === 1 && job.substrates[0] === "pi"), { message: "a job that pins a pi model runs on pi only: substrates must be [pi]", path: ["substrates"] })
 .refine(job => (job.host === undefined && job.studio === undefined) || !job.substrates.includes("antigravity"), { message: "a Studio job or a job on another host cannot run on antigravity", path: ["substrates"] })
 .refine(job => job.hostSession === undefined || job.host !== undefined, { message: "hostSession needs a host", path: ["hostSession"] });

const RangerConfigSchema = z.object({
 version: z.literal(1).default(1),
 maps: z.array(MapSchema).min(1, "at least one map must be registered"),
 auth: AuthSchema.default({}),
 bot: BotSchema.default({}),
 principal: PrincipalSchema.default({}),
 state: StateSchema.default({}),
 workers: WorkersSchema.default({}),
 budget: BudgetSchema.default({}),
 ratify: RatifySchema.default({}),
 intake: IntakeSchema.default({}),
 substrates: SubstratesSchema.default({}),
 selection: z.object({
  substrates: z.array(z.enum(PARSER_SUBSTRATE_NAMES)),
 }).strict().optional(),
 serve: ServeSchema.optional(),
 bus: BusSchema.optional(),
 checkReporter: CheckReporterSchema.optional(),
 prHeadSubmitter: PrHeadSubmitterSchema.optional(),
 /** Scheduled jobs (node #301), by name; absent means none. */
 jobs: z.array(JobSchema).optional().refine(
  jobs => jobs === undefined || new Set(jobs.map(j => j.name)).size === jobs.length,
  "job names must be unique",
 ),
}).superRefine((config, ctx) => {
 const pools = config.maps.flatMap(map => map.workerBackend?.pool ? [map.workerBackend] : []);
 if (pools.some(pool => pool.kind !== "ssh" || pool.stateRoot !== pools[0].stateRoot)) {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["maps"], message: "worker pools require SSH and a shared stateRoot" });
 }
 const lensMs = config.workers.sageLensTimeoutSec * 1000;
 if (lensMs >= SAGE_REVIEW_WAIT_MS) {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["workers", "sageLensTimeoutSec"], message: `a per-lens limit of ${config.workers.sageLensTimeoutSec} s does not fit inside ranger's own wait on one sage review (${SAGE_REVIEW_WAIT_MS / 1000} s)` });
 }
});

export type RangerMapConfig = z.infer<typeof MapSchema>;
export type RangerAuthConfig = z.infer<typeof AuthSchema>;
export type RangerBotConfig = z.infer<typeof BotSchema>;
export type RangerConfig = z.infer<typeof RangerConfigSchema>;
export type RangerJobConfig = z.infer<typeof JobSchema>;

/** The legacy scalar names GitHub only; no cross-host principal fallback. */
export function principalLoginForRepo(config: RangerConfig, repo: string): string | undefined {
 const ref = parseForgeRef(repo);
 const login = config.principal.login;
 return typeof login === "string"
  ? (ref.forge === "github" ? login : undefined)
  : login?.[`${ref.forge}:${ref.host}`];
}
export type RangerServeConfig = z.infer<typeof ServeSchema>;

/** The `serve` block with its defaults filled, present or not. */
export function serveConfig(config: RangerConfig): RangerServeConfig {
 return config.serve ?? ServeSchema.parse({});
}

export interface LoadedConfig {
 config: RangerConfig;
 path: string;
}

/** Where the principal's private config lives when neither the flag nor RANGER_CONFIG names one. */
export function defaultConfigPath(): string {
 return join(liveJournalDir(), "ranger.yaml");
}

/**
 * Resolve the flag, then RANGER_CONFIG, against the caller's cwd; then ~/.config/ranger/ranger.yaml.
 * An arc shim runs ranger from its install dir and passes the caller's cwd as ARC_INVOCATION_CWD.
 */
export function resolveConfigPath(flag: string | undefined, env: NodeJS.ProcessEnv, cwd: string): string {
 const chosen = flag ?? env.RANGER_CONFIG;
 return chosen === undefined ? defaultConfigPath() : resolve(env.ARC_INVOCATION_CWD ?? cwd, chosen);
}

/** Expand a leading `~` (journal path, canonical root). */
export function expandHome(path: string): string {
 if (path === "~") return homedir();
 if (path.startsWith("~/")) return resolve(homedir(), path.slice(2));
 return path;
}

/** The canonical checkout dir for a repo (design §4: probes run there). */
export function canonicalDir(
 config: RangerConfig,
 map: RangerMapConfig,
): string {
 return map.canonical === undefined
  ? join(expandHome(config.state.canonicalRoot), map.repo)
  : expandHome(map.canonical);
}

/**
 * Load and validate ranger.yaml. `RANGER_JOURNAL_PATH` in `env` overrides
 * `state.journalPath` (node #66): the supervisor sets it for worker sessions,
 * so branch code they run opens a per-session temp journal, never the live
 * one. The live processes never set it, and ranger's wrapper unsets it.
 */
export function loadConfig(
 path: string,
 env: NodeJS.ProcessEnv = process.env,
 notice: (line: string) => void = (line) => { process.stderr.write(`${line}\n`); },
): LoadedConfig {
 let raw: string;
 try {
  raw = readFileSync(path, "utf8");
 } catch (error) {
  throw new ConfigError(
   `cannot read config at ${path}: ${(error as Error).message}`,
  );
 }
 let doc: unknown;
 try {
  doc = parse(raw);
 } catch (error) {
  throw new ConfigError(
   `cannot parse YAML at ${path}: ${(error as Error).message}`,
  );
 }
 const parsed = RangerConfigSchema.safeParse(doc ?? {});
 if (!parsed.success) {
  throw new ConfigError(
   `invalid config at ${path}: ${formatZodError(parsed.error)}`,
  );
 }
 if (parsed.data.substrates.pi.reviewEvery > 0) {
  notice(`ranger: substrates.pi.reviewEvery is ignored in ${path}: Pi no longer runs reviews; remove the key`);
 }
 const override = journalPathOverride(env);
 if (override !== undefined) parsed.data.state.journalPath = override;
 return { config: parsed.data, path };
}

function formatZodError(error: z.ZodError): string {
 return error.issues
  .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
  .join("; ");
}

export class ConfigError extends Error {
 override readonly name = "ConfigError";
}

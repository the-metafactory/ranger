import {
 foreignKey,
 index,
 uniqueIndex,
 integer,
 primaryKey,
 sqliteTable,
 text,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { RESUME_REASONS } from "../resume-priority.ts";

/** The substrates a worker session or review runs on (node #45). */
export const SUBSTRATE_NAMES = ["claude", "codex", "antigravity", "pi"] as const;
export type SubstrateName = (typeof SUBSTRATE_NAMES)[number];
export const REVIEW_SUBSTRATE_NAMES = ["claude", "codex", "antigravity"] as const satisfies readonly SubstrateName[];
export const PARSER_SUBSTRATE_NAMES = ["claude", "codex", "pi"] as const satisfies readonly SubstrateName[];

/**
 * Ranger journal schema (design §8) — SQLite at `~/.config/ranger/state.sqlite`.
 *
 * Holds only what the graph cannot: worker liveness/outcomes, the dead-man
 * counter + spawn ledger, the veto cache, and an append-only event log.
 * Everything topological is re-derived per tick. Deleting the journal degrades
 * to re-announcing and re-trying once — never to incorrect graph state and
 * never to forgetting a veto.
 */

export const workers = sqliteTable("workers", {
 nodeId: text("node_id").notNull(),
 root: integer("root").notNull(),
 repo: text("repo").notNull(),
 pid: integer("pid"),
 /** claimed | running | success | failed | parked | released | awaiting-merge | proposed */
 status: text("status").notNull().default("claimed"),
 /** Respawn attempts for this node (design §7: attempt < max → respawn). */
 attempts: integer("attempts").notNull().default(0),
 worktree: text("worktree"),
 startedAt: text("started_at"),
 finishedAt: text("finished_at"),
 /** Outcome summary: worker exit, close receipt, or refusal reason. */
 outcome: text("outcome"),
 parkReason: text("park_reason"),
 /** Discord message id of the confirmed claim-announce. */
 messageId: text("message_id"),
 /** research | implement — the §3 lane the node was claimed into. */
 lane: text("lane"),
 /** The substrate the worker session ran on (claude | codex | antigravity | pi). */
 substrate: text("substrate", { enum: SUBSTRATE_NAMES }),
 /**
  * Occupant generation (the OpenRig occupant-generation pattern, #23
  * amendment): bumped by every run-node start. A supervisor re-checks its
  * generation before each outward action, so a superseded occupant can
  * never push, open a PR, review or close after it was replaced.
  */
 generation: integer("generation").notNull().default(0),
 /** Process group of the headless worker session — sweep kills a dead
  *  supervisor's orphaned group before respawning (F1). */
 workerPgid: integer("worker_pgid"),
 /** Implement-lane phase: implement | review | awaiting-merge | close. */
 phase: text("phase"),
 /** The implement lane's PR number (the F2 resume anchor on GitHub). */
 prNumber: integer("pr_number"),
 /** Original research worktree head, captured before the worker runs. */
 researchBaseSha: text("research_base_sha"),
 /** Sage review rounds run on the PR (the 2-round cap, design §4). */
 reviewRound: integer("review_round").notNull().default(0),
 /** Head SHA of ranger's last recorded sage verdict, and its blocker count. */
 verdictSha: text("verdict_sha"),
 verdictBlockers: integer("verdict_blockers"),
 /** Discord message id of the merge-request card (posted once, idempotent). */
 mergeMessageId: text("merge_message_id"),
 /**
  * The GitHub comment a `propose` research node's `soma graph close --propose`
  * posted (node #246, ruling D8): the comment the principal reacts 👍 on.
  * Null on a `proposed` row when soma's output named no id; ranger never guesses one.
  */
 proposalCommentId: text("proposal_comment_id"),
}, (table) => [primaryKey({ columns: [table.repo, table.nodeId] })]);

export const liveWork = sqliteTable("live_work", {
 repo: text("repo").notNull(),
 nodeId: text("node_id").notNull(),
 generation: integer("generation").notNull(),
 attemptId: text("attempt_id").notNull(),
 sessionId: text("session_id").notNull(),
 substrateSession: integer("substrate_session"),
 lastEvidenceAt: text("last_evidence_at").notNull(),
}, table => [
 primaryKey({ columns: [table.repo, table.nodeId] }),
 foreignKey({ columns: [table.repo, table.nodeId], foreignColumns: [workers.repo, workers.nodeId] }).onDelete("cascade"),
]);

export interface ProcessIdentity { pid: number; started: string }

export const workerStopTargets = sqliteTable("worker_stop_targets", {
 repo: text("repo").notNull(),
 nodeId: text("node_id").notNull(),
 generation: integer("generation").notNull(),
 targets: text("targets", { mode: "json" }).notNull().$type<ProcessIdentity[]>(),
}, table => [primaryKey({ columns: [table.repo, table.nodeId] })]);

export const resumeQueue = sqliteTable("resume_queue", {
 id: integer("id").primaryKey({ autoIncrement: true }),
 repo: text("repo").notNull(),
 nodeId: text("node_id").notNull(),
 root: integer("root").notNull(),
 lane: text("lane", { enum: ["visual", "headless"] }).notNull(),
 queuedAt: text("queued_at").notNull(),
 failedStarts: integer("failed_starts").notNull().default(0),
 /** Why ranger queued it (node #297): "host-load" waits for a quiet host; null is an operator's `--when-free`. */
 reason: text("reason", { enum: RESUME_REASONS }),
}, table => [
 uniqueIndex("resume_queue_repo_node_idx").on(table.repo, table.nodeId),
 index("resume_queue_lane_id_idx").on(table.lane, table.id),
]);

export const events = sqliteTable(
 "events",
 {
  id: integer("id").primaryKey({ autoIncrement: true }),
  at: text("at").notNull(),
  nodeId: text("node_id"),
  repo: text("repo"),
  /** claimed | announced | worker-start | worker-success | closed | decisions-written | refused | parked | released | sweep | deadman-paused | drain | veto */
  kind: text("kind").notNull(),
  detail: text("detail"),
 },
 (table) => [
  // The dashboard reads one node's newest events per card on every poll
  // (node #54); without this the read scans the whole append-only journal.
  index("events_repo_node_id_idx").on(table.repo, table.nodeId, table.id),
 ],
);

export const health = sqliteTable("health", {
 key: text("key").primaryKey(),
 value: text("value").notNull(),
});

/**
 * The veto cache (design §5, node #240): one row per vetoed node, keyed
 * (repo, node). `commentId` is ranger's veto comment, the GitHub record a
 * lost journal is rebuilt from; `root` and `proposalCommentId` are null on a
 * row from before node #240, whose repo is '' (it vetoes the node on every repo).
 */
export const vetoes = sqliteTable("vetoes", {
 repo: text("repo").notNull(),
 nodeId: text("node_id").notNull(),
 root: integer("root"),
 commentId: text("comment_id").notNull(),
 proposalCommentId: text("proposal_comment_id"),
 at: text("at").notNull(),
 detail: text("detail"),
}, (table) => [primaryKey({ columns: [table.repo, table.nodeId] })]);

/**
 * Escalation cards (design §5, build-path step 2) — one row per HITL/
 * provisioning card, keyed `repo:nodeId`. The Discord message id + first-post
 * timestamp back the announce-once / edit-not-repost / age-banding contract:
 * a card is posted once, edited in place thereafter, and aged from `createdAt`.
 */

export const escalations = sqliteTable(
 "escalations",
 {
  /** `${repo}:${nodeId}` — one card per node per repo. */
  key: text("key").primaryKey(),
  root: integer("root").notNull(),
  repo: text("repo").notNull(),
  nodeId: text("node_id").notNull(),
  /** Node title at first post — the closed note keeps a readable remnant. */
  title: text("title"),
  /** The §3 route class at (last) post/edit — escalate-hitl | provisioning. */
  route: text("route"),
  /** The content last sent to Discord — edit-on-change skips identical re-edits. */
  lastContent: text("last_content"),
  /** The Discord channel the card lives in — a moved destination reposts. */
  channelId: text("channel_id"),
  messageId: text("message_id").notNull(),
  createdAt: text("created_at").notNull(),
  lastEditedAt: text("last_edited_at"),
  /** open | closed — the write-side (node #21) transitions to closed on a
   *  principal response or operator verb (design §5); the desk only ever
   *  writes open. */
  status: text("status").notNull().default("open"),
  closedAt: text("closed_at"),
  /** When the queue-exit note was written — reconciles the absent-card scan. */
  notedAt: text("noted_at"),
 },
 (table) => [
  // Hot tick lookups: the active pass (repo+node_id batch) and the absent
  // pass / digest (repo+status open, unreconciled) — composite so the
  // synchronous per-tick queries don't scan every row of the repo. The plain
  // (repo) and (repo,status,noted_at) indexes are REDUNDANT (covered by the
  // composite ones below) and were dropped in migration 0011 — each kept
  // index is maintained on every bounded but frequent card upsert (round-35
  // suggestion).
  index("escalations_repo_node_idx").on(table.repo, table.nodeId),
  // The digest's oldest-first capped read (repo, status open, ordered by
  // created_at) — without this it scans+sorts every open card per day.
  index("escalations_repo_status_created_idx").on(
   table.repo,
   table.root,
   table.status,
   table.createdAt,
  ),
  // The absent-card reconciliation reads open+unnoted rows ORDERED BY
  // created_at (oldest first) with a LIMIT — a covering index for the sort,
  // so historical open cards don't make the per-tick reconciliation scan
  // sort every matching row (round-29 review).
  index("escalations_repo_status_noted_created_idx").on(
   table.repo,
   table.root,
   table.status,
   table.notedAt,
   table.createdAt,
   table.nodeId,
  ),
 ],
);

/**
 * One card message per (card, destination-channel) pair: when a map's
 * channel moves away and back, the original message is recovered instead of
 * posting a duplicate (design §5 — one card per node).
 */
export const escalationDestinations = sqliteTable(
 "escalation_destinations",
 {
  /** `${repo}:${nodeId}` — matches escalations.key. */
  key: text("key").notNull(),
  channelId: text("channel_id").notNull(),
  messageId: text("message_id").notNull(),
  createdAt: text("created_at").notNull(),
 },
 (table) => [primaryKey({ columns: [table.key, table.channelId] })],
);

/**
 * Substrate quota readings (node #45): one row per substrate, upserted on
 * every read. `ranger serve` and successive ticks share them through SQLite.
 */
export const substrateReadings = sqliteTable("substrate_readings", {
 /** claude | codex | antigravity | pi */
 substrate: text("substrate", { enum: SUBSTRATE_NAMES }).primaryKey(),
 /** ISO timestamp of the reading. */
 readAt: text("read_at").notNull(),
 /** 5-hour window usage percent (0–100), null when the substrate doesn't report one. */
 fiveHourUsedPct: integer("five_hour_used_pct"),
 /** 7-day window usage percent (0–100), null when the substrate doesn't report one. */
 sevenDayUsedPct: integer("seven_day_used_pct"),
 /** Per-window reset times; old rows remain null until the next quota read. */
 fiveHourResetsAt: text("five_hour_resets_at"),
 sevenDayResetsAt: text("seven_day_resets_at"),
 /** ISO timestamp: the earliest resetsAt across reported windows. */
 resetsAt: text("resets_at"),
 /** True when the substrate is capped (rate limit hit). */
 capped: integer("capped", { mode: "boolean" }).notNull().default(false),
 /** ISO timestamp: capped until this time (from the substrate's own resetsAt). */
 cappedUntil: text("capped_until"),
});

/** What a substrate session was (node #56): a build, a fix pass or a sage round. */
export const SESSION_KINDS = ["worker", "fix-pass", "review"] as const;
export type SessionKind = (typeof SESSION_KINDS)[number];

/** How a substrate session ended (node #56). */
export const SESSION_OUTCOMES = ["ok", "failed", "capped", "transient"] as const;
export type SessionOutcome = (typeof SESSION_OUTCOMES)[number];

/**
 * One row per substrate session (node #56): written by the implement lane as
 * a worker session or a sage round starts and ends, counted by `ranger serve`.
 * An open row (no `ended_at`) is a session still running, or one whose
 * supervisor died. Rows past the retention window are pruned on write.
 */
export const substrateSessions = sqliteTable(
 "substrate_sessions",
 {
  id: integer("id").primaryKey({ autoIncrement: true }),
  substrate: text("substrate", { enum: SUBSTRATE_NAMES }).notNull(),
  kind: text("kind", { enum: SESSION_KINDS }).notNull(),
  repo: text("repo").notNull(),
  nodeId: text("node_id").notNull(),
  /** The supervisor generation that opened the row: only that supervisor runs it. */
  generation: integer("generation").notNull(),
  startedAt: text("started_at").notNull(),
  endedAt: text("ended_at"),
  outcome: text("outcome", { enum: SESSION_OUTCOMES }),
  /** The model ranger pinned for a worker session (node #60); null for a sage round or an unpinned one. */
  model: text("model"),
 },
 (table) => [
  index("substrate_sessions_started_at_idx").on(table.startedAt),
  index("substrate_sessions_substrate_started_idx").on(table.substrate, table.startedAt),
  index("substrate_sessions_node_open_idx").on(table.repo, table.nodeId, table.endedAt),
  index("substrate_sessions_ended_at_idx").on(table.endedAt),
 ],
);

/**
 * Which substrate wrote each pushed SHA (node #45), keyed per repo: review
 * selection reads the PR head's author here. An unknown SHA counts as
 * Pi-written. Rows past the retention window are pruned on write.
 */
export const headSubstrates = sqliteTable(
 "head_substrates",
 {
  repo: text("repo").notNull(),
  sha: text("sha").notNull(),
  nodeId: text("node_id").notNull(),
  /** claude | codex | antigravity | pi */
  substrate: text("substrate", { enum: SUBSTRATE_NAMES }).notNull(),
  recordedAt: text("recorded_at").notNull(),
 },
 (table) => [
  primaryKey({ columns: [table.repo, table.sha] }),
  index("head_substrates_recorded_at_idx").on(table.recordedAt),
 ],
);

/**
 * Human-observation intake (node #247, #21 rulings D3, D11, D17): how far
 * ranger has read each map's Discord thread. One row per thread, holding the
 * newest message id read; the next read asks for messages after it.
 */
export const intakeCursors = sqliteTable("intake_cursors", {
 channelId: text("channel_id").primaryKey(),
 lastMessageId: text("last_message_id").notNull(),
 updatedAt: text("updated_at").notNull(),
});

/**
 * One draft node card per principal message (node #247, ruling D12), keyed by
 * the Discord message id: a message read twice finds its draft here and posts
 * no second card. The principal's 👍 files it, the ❌ discards it (node #251).
 */
export const intakeDrafts = sqliteTable(
 "intake_drafts",
 {
  messageId: text("message_id").primaryKey(),
  channelId: text("channel_id").notNull(),
  repo: text("repo").notNull(),
  root: integer("root").notNull(),
  authorId: text("author_id").notNull(),
  title: text("title").notNull(),
  checkpoint: text("checkpoint").notNull(),
  /** The principal's message, verbatim as Discord returned it. */
  body: text("body").notNull(),
  messageUrl: text("message_url").notNull(),
  /** Which drafter wrote the spec: `claude` or `deterministic` (D12). */
  drafter: text("drafter").notNull(),
  /** The drafted kind (migration 0026); null when the drafter set none. */
  kind: text("kind"),
  /** The drafted probes, a JSON array; null when the drafter set none. */
  probes: text("probes"),
  /** The draft card ranger posted in the thread. */
  cardMessageId: text("card_message_id").notNull(),
  /**
   * draft → filing (written before `graph add`) → filed; or draft →
   * discarded (node #251, ruling D14); or draft → superseding (the
   * correction's card posted) → superseded (the old card edited, node #241).
   */
  status: text("status").notNull().default("draft"),
  createdAt: text("created_at").notNull(),
  /**
   * The hash of the spec the card showed (ruling D13): the 👍 binds to it.
   * Null on a draft posted before node #251, which cannot be filed.
   */
  specHash: text("spec_hash"),
  /** The node the 👍 filed (ruling D14); the tracker's marker is the binding record (D1). */
  filedNode: text("filed_node"),
  /** When the gate last read the card's reactions; the rotation key. */
  gateReadAt: text("gate_read_at"),
  /**
   * The drafted parent and autonomy, journaled so the spec hash (D13) reads
   * what the card showed instead of re-deriving it. The SQL defaults only
   * backfill rows drafted before node #251 (parent = root); every insert
   * names both.
   */
  parent: integer("parent").notNull(),
  autonomy: text("autonomy").notNull(),
  /**
   * The supersede chain (node #241, ruling D13; migration 0027). A row keyed
   * by a correction reply names the draft it replaced; the replaced row goes
   * superseding → superseded. Null on a draft of the mention itself.
   */
  supersedes: text("supersedes"),
  /** The @-mention a corrected draft traces back to: its marker and link. Null on the mention's own draft. */
  originMessageId: text("origin_message_id"),
 },
 (table) => [
  index("intake_drafts_repo_root_idx").on(table.repo, table.root),
  index("intake_drafts_channel_status_idx").on(table.channelId, table.status),
  index("intake_drafts_card_idx").on(table.cardMessageId),
  index("intake_drafts_supersedes_idx").on(table.supersedes),
 ],
);

/** A job run's states (node #301): queued → running → succeeded | failed. */
export const JOB_RUN_STATUSES = ["queued", "running", "succeeded", "failed"] as const;
export type JobRunStatus = (typeof JOB_RUN_STATUSES)[number];

/**
 * Scheduled job runs (node #301): one row per enqueue that queued. A job is
 * named in ranger.yaml `jobs`; it claims no node and writes no graph. At most
 * one run per job is queued at once (the partial unique index), so a second
 * enqueue before the run starts is a no-op. A running row holds its resource
 * lane like an implement session (`Journal.laneHolder`).
 */
export const jobRuns = sqliteTable(
 "job_runs",
 {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** The run ledger's `run_id`, fixed at enqueue: an envelope repeated after a crash names the same run. */
  runUuid: text("run_uuid").notNull(),
  name: text("name").notNull(),
  params: text("params", { mode: "json" }).$type<Record<string, string>>().notNull().default({}),
  queueKey: text("queue_key").notNull().default("[]"),
  policy: text("policy", { enum: ["local", "cloud"] }),
  lane: text("lane", { enum: ["visual", "headless", "none"] }).notNull(),
  status: text("status", { enum: JOB_RUN_STATUSES }).notNull().default("queued"),
  queuedAt: text("queued_at").notNull(),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
  /** The detached `ranger job run` supervisor. */
  pid: integer("pid"),
  /** The skill session's process group, killed on the wall-clock budget. */
  pgid: integer("pgid"),
  substrate: text("substrate", { enum: SUBSTRATE_NAMES }),
  /** Why a run failed: budget | exit <n> | crashed | spawn | substrate. */
  reason: text("reason"),
  /** What the skill reported (its result file), kept whether or not it rides the ledger. */
  result: text("result"),
  /** The session log. */
  log: text("log"),
  /**
   * When the run's envelope was handed to the ledger. A finished run with
   * none was cut off between its terminal status and its emit; the tick's
   * job sweep reports it once its supervisor is gone.
   */
  reportedAt: text("reported_at"),
 },
 (table) => [
  uniqueIndex("job_runs_one_queued_idx").on(table.name, table.queueKey).where(sql`status = 'queued'`),
  index("job_runs_status_idx").on(table.status, table.id),
  index("job_runs_unreported_idx").on(table.id).where(sql`reported_at IS NULL AND status IN ('succeeded', 'failed')`),
 ],
);

export const workerPlacement = sqliteTable("worker_placement", {
 repo: text("repo").notNull(),
 nodeId: text("node_id").notNull(),
 root: integer("root").notNull(),
 configFile: text("config_file").notNull(),
 stateRoot: text("state_root").notNull(),
 intent: text("intent").notNull(),
}, table => [
 primaryKey({ columns: [table.repo, table.nodeId] }),
 foreignKey({ columns: [table.repo, table.nodeId], foreignColumns: [workers.repo, workers.nodeId] }).onDelete("cascade"),
]);

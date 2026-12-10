import { principalLoginForRepo } from "./config.ts";
import { mapKey, mapOrder } from "./maps.ts";
export const LAST_ESCALATE_MAP = "escalate.lastMap";
import { join } from "node:path";
import type { RangerConfig, RangerMapConfig } from "./config.ts";
import type { EscalationDiscord } from "./discord.ts";
import { classify, hitlWaiting, loadProbeRegistry, type ClassifiedNode } from "./route.ts";
import { cachedRootAuthor, needsRootAuthor, readRootAuthor } from "./root-author.ts";
import { BudgetDeferral, budgetPolicy, budgetedRead } from "./budget.ts";
import { readFrontier } from "./frontier-cache.ts";
import type { RunMemo } from "./run-memo.ts";
import { AUDIT_CALL_TIMEOUT_MS, GRAPH_CALL_TIMEOUT_MS, graphAudit, graphNode } from "./graph.ts";
import { LeaseLostError, type OwnedCheck, withEscalateLock } from "./lock.ts";
import type { ResolvedToken } from "./token-gate.ts";
import type { Journal } from "./journal.ts";
import {
  ABSENT_RESERVE,
  type EscalateMapResult,
  type EscalateResult,
  cardNeeded,
  dayDiff,
  digestAction,
  markAbsentCards,
  proposalNode,
  refusedNode,
  resolveDeskContext,
  sanitizeGraphText,
  syncActivePage,
} from "./card-sync.ts";

export type { EscalateResult } from "./card-sync.ts";
import {
  type DigestMapResult,
  type DigestResult,
  digestContent,
  syncDailyDigest,
} from "./digest.ts";

export type { DigestResult } from "./digest.ts";

/** One pass's wall-clock budget: after this the pass defers remaining cards
 *  and returns, so the escalation lane never blocks the walk lane (the tick
 *  awaits escalateMaps before walk). */
const MAX_PASS_MS = 120_000;

/**
 * Escalation desk (design §5, build-path step 2) — graph-read-only.
 *
 * The map posts the principal a card: one HITL/provisioning card per frontier
 * node in each map's Discord thread, announce-once and edited-not-reposted
 * (the card updates in place via the journal-cached message id), aged from
 * first post (day 1 age shown, 3+ louder, 7+ marked overdue). Plus a daily
 * digest: aged cards + audit findings + budget/spend. v1 writes nothing to the
 * graph (node #8: reads are outside the doctrine's teeth) — its only side
 * effects are Discord messages and the journal `escalations` table. No card
 * pings the principal: the overdue state is ranger's, and Vigil's text is the
 * interruption that answers it.
 */

/**
 * The Discord API base for production, with a hardened test seam — shared
 * with the walker announcer (src/discord.ts).
 */

function emptyMapResult(map: RangerMapConfig): EscalateMapResult {
 return { repo: map.repo, kind: "cards", ok: true, posted: [], edited: [], deferred: [], keptOpen: [], closed: [], cardErrors: [], cards: [] };
}

async function escalateOneMap(
  config: RangerConfig,
  map: RangerMapConfig,
  journal: Journal,
  registry: ReturnType<typeof loadProbeRegistry>,
  opts: { now: Date; passDeadline: number; owned: OwnedCheck; clock?: () => number; memo?: RunMemo },
): Promise<EscalateMapResult> {
  const { now, passDeadline, owned, clock = Date.now, memo } = opts;
  const base = emptyMapResult(map);

  // Pre-map deadline gate: if the tick-wide pass deadline has already passed
  // (a prior map consumed it), skip this map's graph calls entirely — its
  // cards are served next tick. This keeps the per-map overhead bounded so
  // the end-to-end pass can't drift unboundedly past the deadline (round-30
  // review: the 120s bound is not just the budget's charge gate).
  if (clock() >= passDeadline) {
    return {
      ...base,
      budgetDeferred: "pass deadline reached before this map",
    };
  }

  let token: ResolvedToken;
  let client: EscalationDiscord;
  try {
    ({ token, client } = await resolveDeskContext(config, map));
  } catch (error) {
    return {
      ...base,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    const { frontier, briefs } = await readFrontier({
      journal,
      repo: map.repo,
      root: map.root,
      token,
      policy: budgetPolicy(config),
      maxAgeMs: config.budget.frontierMaxAgeMin * 60_000,
      now,
      timeoutMs: GRAPH_CALL_TIMEOUT_MS,
      // The walk runs the audit (minutes on a large map); the pass serves its
      // cached result and audits only a map that has none, within the
      // graph-call bound, so it fits its 120s budget.
      audit: "if-missing",
      auditTimeoutMs: GRAPH_CALL_TIMEOUT_MS,
      memo,
    });

    // A `propose` research node the walk takes gets no HITL card (node #246, D6).
    // Read once, only when the frontier holds a node it gates.
    const rootAuthor = cachedRootAuthor(journal, map.repo, map.root) ?? (!needsRootAuthor(frontier.frontier) ? undefined : await readRootAuthor({
      journal,
      repo: map.repo,
      root: map.root,
      token,
      policy: budgetPolicy(config),
      now,
      timeoutMs: Math.max(1, Math.min(GRAPH_CALL_TIMEOUT_MS, passDeadline - clock())),
    }));
    // A vetoed node back on the frontier carries the refused card, whatever
    // its route (node #240, ruling D7): the principal's to take.
    const vetoes = new Map(journal.vetoesFor(map.repo).map((veto) => [veto.nodeId, veto]));
    const classified = frontier.frontier.map((entry) => {
      const veto = vetoes.get(entry.ref.id);
      if (veto !== undefined) return refusedNode(veto, entry.node.title);
      return classify(entry, map.repo, map.walk, registry, {
        botIdentity: config.bot.identity,
        allowlist: map.nodes,
        skip: map.skip,
        briefs,
        principal: principalLoginForRepo(config, map.repo),
        rootAuthor,
      });
    });
    const readNode = (id: string) => {
      if (clock() >= passDeadline) throw new BudgetDeferral("graph closure pass deadline reached");
      return budgetedRead(journal, map.repo, token, budgetPolicy(config), now, () => {
        const remaining = passDeadline - clock();
        if (remaining <= 0) throw new BudgetDeferral("graph closure pass deadline reached");
        return graphNode(map.repo, id, token, { timeoutMs: Math.min(GRAPH_CALL_TIMEOUT_MS, remaining) });
      });
    };
    const proposals = await proposalCards(journal, map, readNode, base);
    const briefHeld = classified.filter((n) => n.route.route === "brief-not-ready");
    const needed = [
      ...hitlWaiting(classified),
      ...classified.filter((n) => n.route.route === "provisioning"),
      ...briefHeld,
      ...classified.filter((n) => n.route.route === "proposal" || n.route.route === "refused"),
      ...proposals,
    ].filter(cardNeeded);
    if (!briefs.ok) base.cardErrors.push(`build briefs unverified: ${briefs.error}`);

    // The absent-card reconciliation runs FIRST so its GUARANTEED reserved
    // ops also get a FRESH wall-clock window — if it ran after the active
    // pass and the active pass's rate-limited ops consumed the 120s deadline,
    // every absent Discord call would immediately defer and an obsolete
    // actionable card could starve despite the reserve (round-37 review). The
    // active pass then uses the remaining deadline; its deferred cards are
    // served next tick (only absent carries the hard guarantee). Total
    // per-tick bound is still MAX_CARDS_PER_TICK (active cap + absent
    // reserve).
    // A build node held only because the audit was unreadable gets no card,
    // and keeps any brief card it has: its readiness is unknown, not fixed.
    const neededIds = new Set([...needed, ...briefHeld].map((n) => n.id));
    const absent = await markAbsentCards(
      {
        client,
        journal,
        map,
        now,
        budget: { remaining: ABSENT_RESERVE, deadline: passDeadline },
        owned,
        readNode,
      },
      neededIds,
    );
    base.keptOpen.push(...absent.keptOpen);
    base.closed.push(...absent.closed);
    base.cards.push(...absent.cards);
    base.deferred.push(...absent.deferred);
    base.cardErrors.push(...absent.errors);
    const active = await syncActivePage({
      client,
      config,
      map,
      journal,
      now,
      passDeadline,
      needed,
      owned,
    });
    base.posted.push(...active.posted);
    base.edited.push(...active.edited);
    base.deferred.push(...active.deferred);
    base.cardErrors.push(...active.cardErrors);

    return { ...base, cards: [...base.cards, ...active.cards] };
  } catch (error) {
    // A budget deferral returns BEFORE the absent-card pass: an unread
    // frontier must never read as "every card left the queue".
    if (error instanceof BudgetDeferral) {
      return { ...base, budgetDeferred: error.message };
    }
    return {
      ...base,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * The cards of this map's `proposed` research nodes (node #246). They are
 * claimed, so off the frontier: each card comes from the worker row. The
 * title is the card's own when it has one (the node's HITL card before the
 * claim, or an earlier proposal card), else one node read.
 */
async function proposalCards(
  journal: Journal,
  map: RangerMapConfig,
  readNode: (id: string) => Promise<{ node: { title: string } }>,
  base: EscalateMapResult,
): Promise<ClassifiedNode[]> {
  const cards: ClassifiedNode[] = [];
  for (const row of journal.listWorkers(map.repo, map.root)) {
    if (row.status !== "proposed") continue;
    let title = journal.getEscalation(map.repo, row.nodeId)?.title ?? null;
    if (title === null) {
      try {
        title = (await readNode(row.nodeId)).node.title;
      } catch (error) {
        if (error instanceof BudgetDeferral) base.deferred.push(row.nodeId);
        else base.cardErrors.push(`#${row.nodeId}: proposal card title read failed: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
    }
    cards.push(proposalNode(row, title));
  }
  return cards;
}

/** The cards run across every registered map. */
export async function escalateMaps(
  config: RangerConfig,
  journal: Journal,
  opts: { now?: Date; clock?: () => number; passMs?: number; step?: (map: RangerMapConfig, deadline: number) => Promise<EscalateMapResult>; memo?: RunMemo } = {},
): Promise<EscalateResult> {
  return withEscalateLock(journal, async (owned) => {
    const now = opts.now ?? new Date();
    // ONE tick-wide deadline for the whole escalation pass — maps are
    // serialized, so a fresh 120s per map would let a two-map config hold
    // walk for ~240s (round-28 review: "escalation never blocks walking"
    // is bounded at the TICK scope, not per map). Deferred maps/cards are
    // served next tick.
    const clock = opts.clock ?? Date.now;
    const passDeadline = clock() + (opts.passMs ?? MAX_PASS_MS);
    const registry = loadProbeRegistry();
    const reports = new Map<string, EscalateMapResult>();
    for (const map of mapOrder(config.maps, journal.getHealth(LAST_ESCALATE_MAP))) {
      if (clock() >= passDeadline) {
        reports.set(mapKey(map), { ...emptyMapResult(map), budgetDeferred: "pass deadline reached before this map" });
        continue;
      }
      let result: EscalateMapResult;
      try {
        owned();
        result = await (opts.step ? opts.step(map, passDeadline) :
          escalateOneMap(config, map, journal, registry, { now, passDeadline, owned, clock, memo: opts.memo }));
        if (result.budgetDeferred === undefined) journal.setHealth(LAST_ESCALATE_MAP, mapKey(map));
      } catch (error) {
        result = { ...emptyMapResult(map), ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      reports.set(mapKey(map), result);
      try { owned(); } catch (error) { if (error instanceof LeaseLostError) break; throw error; }
    }
    const maps = config.maps.flatMap(map => {
      const report = reports.get(mapKey(map));
      return report === undefined ? [] : [report];
    });
    return { generatedAt: now.toISOString(), maps };
  });
}

async function digestOneMap(
  config: RangerConfig,
  map: RangerMapConfig,
  journal: Journal,
  now: Date,
  owned: OwnedCheck,
): Promise<DigestMapResult> {
  const base: DigestMapResult = {
    repo: map.repo,
    kind: "digest",
    ok: true,
    cards: [],
    receiptLessCloses: [],
    openWithoutCheckpoint: [],
    openClaims: [],
    budget: {
      spawnsToday: journal.spawnsToday(now),
      spawnCapPerDay: config.workers.spawnCapPerDay,
      deadman: journal.deadmanCount(),
      paused: journal.isPaused(),
    },
    digestMessageId: "",
    posted: false,
    action: "unchanged" as const,
  };

  // The digest is one logical op per map, but it must still not hold the
  // tick past a bound under rate-limiting — a generous per-digest deadline
  // (round-27 review: the cooldown cap already bounds each wait).
  const digestDeadline = Date.now() + MAX_PASS_MS;

  let token: ResolvedToken;
  let client: EscalationDiscord;
  try {
    ({ token, client } = await resolveDeskContext(config, map));
  } catch (error) {
    return {
      ...base,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  try {
    // Every graph call is TIMEOUT-bound: a hung `soma` audit must not hold
    // the shared escalation lock indefinitely (blocking later card + digest
    // runs). Capped by both the graph-call timeout and the remaining digest
    // deadline (round-30 blocker).
    const remainingMs = Math.max(0, digestDeadline - Date.now());
    const audit = await budgetedRead(
      journal,
      map.repo,
      token,
      budgetPolicy(config),
      now,
      () =>
        graphAudit(map.repo, map.root, token, {
          timeoutMs: Math.min(
            AUDIT_CALL_TIMEOUT_MS,
            remainingMs || AUDIT_CALL_TIMEOUT_MS,
          ),
        }),
    );
    // Open cards only — capped to what the digest renders (≤15), with the
    // total + age aggregates from the same query, so the daily read doesn't
    // grow with historical escalations (round-17/20 reviews).
    const openCards = journal.listOpenEscalations(map.repo, now, {
      root: map.root,
      limit: 15,
    });
    const open = openCards.rows.map((row) => ({
      nodeId: row.nodeId,
      title: row.title ?? `#${sanitizeGraphText(row.nodeId)}`,
      route: row.route ?? "escalate-hitl",
      ageDays: dayDiff(row.createdAt, now),
      messageId: row.messageId,
    }));

    const content = digestContent({
      map,
      cards: open,
      openCount: openCards.total,
      ageCounts: openCards,
      audit,
      budget: base.budget,
      now,
    });

    // Digest delivery is its own state machine (cached post/edit/repost) —
    // see syncDailyDigest.
    const synced = await syncDailyDigest({
      client,
      journal,
      mapKey: mapKey(map),
      content,
      now,
      deadline: digestDeadline,
      owned,
    });

    return {
      ...base,
      cards: open,
      receiptLessCloses: audit.closedWithoutReceipt,
      openWithoutCheckpoint: audit.openWithoutCheckpoint,
      openClaims: audit.openClaimed,
      digestMessageId: synced.messageId,
      posted: synced.posted,
      // Honest label for the operator: fresh post | in-place edit | no-op.
      action: digestAction(synced.posted, synced.edited),
    };
  } catch (error) {
    return {
      ...base,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** The daily digest run across every registered map. */
export async function runDigest(
  config: RangerConfig,
  journal: Journal,
  opts: { now?: Date } = {},
): Promise<DigestResult> {
  return withEscalateLock(journal, async (owned) => {
    const now = opts.now ?? new Date();
    const maps: DigestMapResult[] = [];
    for (const map of config.maps) {
      maps.push(await digestOneMap(config, map, journal, now, owned));
    }
    return { generatedAt: now.toISOString(), maps };
  });
}

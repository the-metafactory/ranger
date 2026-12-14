import { isAbsolute, resolve } from "node:path";
import { safeGit } from "./git-ops.ts";

const DEFAULT_LINE = /^\s*(?:[-*]\s*)?Default:\s*(\S.*)$/i;
const DEFAULTS_HEADING = "## Defaults taken";
const MAX_DEFAULT_CHARS = 3000;
const DROPPED_NOTE = /^\s*\*\((\d+) more defaults? not listed here; see the commit messages\.\)\*\s*$/;

function tidy(line: string): string {
 return line.trim().replaceAll("`", "'");
}

function droppedNote(dropped: number): string {
 return `*(${dropped} more ${dropped === 1 ? "default" : "defaults"} not listed here; see the commit messages.)*`;
}

function withinBudget(defaults: readonly string[]): { kept: string[]; dropped: number } {
 const kept: string[] = [];
 let used = 0;
 for (const d of defaults) {
  if (kept.length > 0 && used + d.length > MAX_DEFAULT_CHARS) break;
  kept.push(d);
  used += d.length;
 }
 return { kept, dropped: defaults.length - kept.length };
}

/** The `Default:` lines in commit messages, first seen first, each once. */
export function defaultsFromMessages(messages: string): string[] {
 const seen = new Set<string>();
 for (const line of messages.split(/\r?\n/)) {
  const m = DEFAULT_LINE.exec(line);
  if (m !== null) seen.add(tidy(m[1]));
 }
 return [...seen];
}

/** The defaults the branch's commits since `origin/<base>` record; none when git cannot say. */
export async function branchDefaults(worktree: string, base: string): Promise<string[]> {
 const log = await safeGit(["--no-replace-objects", "log", "--format=%B", `origin/${base}..HEAD`], { cwd: worktree, timeoutMs: 30_000 });
 return log.code === 0 ? defaultsFromMessages(log.stdout) : [];
}

/** The PR body section listing the defaults, or nothing when there are none. A default is listed whole or not at all. */
export function defaultsSection(defaults: readonly string[]): string[] {
 if (defaults.length === 0) return [];
 const { kept, dropped } = withinBudget(defaults.map(tidy));
 return [
  "",
  DEFAULTS_HEADING,
  "",
  "The worker settled these open choices with the simplest reversible option. Overturn one with a comment or a revert.",
  "",
  ...kept.map((d) => `- ${d}`),
  ...(dropped === 0 ? [] : ["", droppedNote(dropped)]),
 ];
}

/** The defaults a PR body's section lists, and how many it says it left out, read back for the close receipt. */
export function defaultsFromBody(body: string | undefined): { listed: string[]; dropped: number } {
 const lines = (body ?? "").split(/\r?\n/);
 const at = lines.findIndex((l) => l.trim() === DEFAULTS_HEADING);
 if (at === -1) return { listed: [], dropped: 0 };
 const listed: string[] = [];
 let dropped = 0;
 for (const line of lines.slice(at + 1)) {
  if (/^#{1,6}\s/.test(line)) break;
  const note = DROPPED_NOTE.exec(line);
  if (note !== null) dropped = Number(note[1]);
  const m = /^\s*-\s+(\S.*)$/.exec(line);
  if (m !== null) listed.push(tidy(m[1]));
 }
 return { listed, dropped };
}

const ABLATION_LINE = /^\s*(?:[-*]\s*)?Ablation:\s*(\S.*)$/i;
const ABLATION_HEADING = "## Ablation";

/** The path of the ablation report the commit messages name, the last one given. */
export function ablationPathFromMessages(messages: string): string | undefined {
 let path: string | undefined;
 for (const line of messages.split(/\r?\n/)) {
  const m = ABLATION_LINE.exec(line);
  if (m !== null) path = m[1].trim().replace(/^`|`$/g, "");
 }
 return path;
}

/** One report row per variant: name, status, run count, mean score and cost, copied from the report's Variants table. */
export function ablationRows(report: string): string[] {
 const lines = report.split(/\r?\n/);
 const at = lines.findIndex((l) => l.trim() === "## Variants");
 if (at === -1) return [];
 const rows: string[] = [];
 let header: string[] | undefined;
 for (const line of lines.slice(at + 1)) {
  if (/^#{1,6}\s/.test(line)) break;
  if (!line.trim().startsWith("|")) continue;
  const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  if (header === undefined) { header = cells; continue; }
  const columns = header;
  if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
  const col = (name: string): string | undefined => cells[columns.indexOf(name)];
  const variant = col("Variant");
  if (variant === undefined || variant === "") continue;
  const parts = [`status ${col("Status") ?? "unknown"}`, `${col("Runs") ?? "?"} runs`, `mean score ${col("Mean score") ?? "?"}`, `cost USD ${col("Cost (USD)") ?? "?"}`];
  rows.push(`- \`${variant.replaceAll("`", "'")}\`: ${parts.join(", ")}`);
 }
 return rows;
}

/** The PR body's Ablation section: the report's per-variant numbers, or a plain note that none was found. */
export function ablationSection(report: string | undefined): string[] {
 const rows = report === undefined ? [] : ablationRows(report);
 return ["", ABLATION_HEADING, "", ...(rows.length === 0 ? ["No ablation report found."] : rows)];
}

/** The report text the branch's commit messages point at, read from the worktree; undefined when none is named or readable. */
export async function branchAblationReport(worktree: string, base: string): Promise<string | undefined> {
 const log = await safeGit(["--no-replace-objects", "log", "--format=%B", `origin/${base}..HEAD`], { cwd: worktree, timeoutMs: 30_000 });
 if (log.code !== 0) return undefined;
 const path = ablationPathFromMessages(log.stdout);
 if (path === undefined) return undefined;
 const file = Bun.file(isAbsolute(path) ? path : resolve(worktree, path));
 return (await file.exists()) ? file.text() : undefined;
}

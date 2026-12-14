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

/** The commit messages of the branch since `origin/<base>`; undefined when git cannot say. */
export async function branchMessages(worktree: string, base: string): Promise<string | undefined> {
 const log = await safeGit(["--no-replace-objects", "log", "--format=%B", `origin/${base}..HEAD`], { cwd: worktree, timeoutMs: 30_000 });
 return log.code === 0 ? log.stdout : undefined;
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

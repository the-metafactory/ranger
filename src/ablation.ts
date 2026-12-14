import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

const ABLATION_LINE = /^\s*(?:[-*]\s*)?Ablation:\s*(\S.*)$/i;
const ABLATION_HEADING = "## Ablation";
const MAX_REPORT_BYTES = 1_000_000;
const LABEL = /^[\w.-]{1,40}$/;
const NUMBER = /^(?:\d+(?:\.\d+)?|n\/a|unmeasured)$/;
const STATUS = /^(?:scored|could-not-run)$/;

/** What the worker's commit messages say about its ablation report. */
export type AblationReport =
 | { state: "none" }
 | { state: "unreadable"; reason: string }
 | { state: "read"; text: string };

/** The path of the ablation report the commit messages name, the last one given. */
export function ablationPathFromMessages(messages: string): string | undefined {
 let path: string | undefined;
 for (const line of messages.split(/\r?\n/)) {
  const m = ABLATION_LINE.exec(line);
  if (m !== null) path = m[1].trim().replace(/^`|`$/g, "");
 }
 return path;
}

function cell(value: string | undefined, allowed: RegExp): string {
 return value !== undefined && allowed.test(value) ? value : "?";
}

/** One row per variant: name, status, run count, mean score and cost, copied from the report's Variants table. Only labels and numbers pass. */
export function ablationRows(report: string): string[] {
 const lines = report.split(/\r?\n/);
 const at = lines.findIndex((l) => l.trim() === "## Variants");
 if (at === -1) return [];
 const rows: string[] = [];
 let columns: string[] | undefined;
 for (const line of lines.slice(at + 1)) {
  if (/^#{1,6}\s/.test(line)) break;
  if (!line.trim().startsWith("|")) continue;
  const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  if (columns === undefined) { columns = cells; continue; }
  if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
  const header = columns;
  const col = (name: string): string | undefined => cells[header.indexOf(name)];
  const variant = col("Variant");
  if (variant === undefined || !LABEL.test(variant)) continue;
  const parts = [`status ${cell(col("Status"), STATUS)}`, `${cell(col("Runs"), NUMBER)} runs`, `mean score ${cell(col("Mean score"), NUMBER)}`, `cost USD ${cell(col("Cost (USD)"), NUMBER)}`];
  rows.push(`- \`${variant}\`: ${parts.join(", ")}`);
 }
 return rows;
}

/** The PR body's Ablation section: the report's per-variant numbers, or a plain note on why there are none. */
export function ablationSection(report: AblationReport): string[] {
 const head = ["", ABLATION_HEADING, ""];
 if (report.state === "none") return [...head, "No ablation report found."];
 if (report.state === "unreadable") return [...head, `An ablation report was named but not used: ${report.reason}.`];
 const rows = ablationRows(report.text);
 return [...head, ...(rows.length === 0 ? ["An ablation report was named but has no Variants table to copy."] : rows)];
}

/** The report the commit messages name, read only from inside the worktree: a regular file, at most 1 MB. */
export async function branchAblationReport(worktree: string, messages: string | undefined): Promise<AblationReport> {
 if (messages === undefined) return { state: "unreadable", reason: "git could not list the branch's commits" };
 const path = ablationPathFromMessages(messages);
 if (path === undefined) return { state: "none" };
 if (isAbsolute(path)) return { state: "unreadable", reason: "the path is absolute; name it relative to the worktree" };
 try {
  const full = await realpath(resolve(worktree, path));
  const inside = relative(await realpath(worktree), full);
  if (inside.startsWith("..") || isAbsolute(inside)) return { state: "unreadable", reason: "the path leaves the worktree" };
  const info = await stat(full);
  if (!info.isFile()) return { state: "unreadable", reason: "it is not a regular file" };
  if (info.size > MAX_REPORT_BYTES) return { state: "unreadable", reason: "it is over 1 MB" };
  return { state: "read", text: await readFile(full, "utf8") };
 } catch (error) {
  return { state: "unreadable", reason: `it could not be read (${error instanceof Error ? (error as NodeJS.ErrnoException).code ?? "error" : "error"})` };
 }
}

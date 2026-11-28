export function descendantsOf<T extends { pid: number; ppid: number }>(rows: T[], roots: Set<number>): Set<T> {
 const kept = new Set(roots);
 let size = 0;
 while (kept.size !== size) {
  size = kept.size;
  for (const row of rows) if (kept.has(row.ppid)) kept.add(row.pid);
 }
 return new Set(rows.filter((row) => kept.has(row.pid)));
}

export function cpuList(data: string) {
 let last = -1;
 return data.split(",").map(part => {
  const match = /^(\d+)(?:-(\d+))?$/.exec(part);
  if (!match) throw Error("Invalid Linux CPU range");
  const first = Number(match[1]), end = part.includes("-") ? Number(match[2]) : first;
  if (first <= last || first > end || end > 0xffffffff) throw Error("Invalid Linux CPU list");
  last = end;
  return { first, end };
 });
}

export function countCpus(ranges: ReturnType<typeof cpuList>) {
 return ranges.reduce((n, range) => n + range.end - range.first + 1, 0);
}

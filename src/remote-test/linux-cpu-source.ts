import { readFileSync } from "node:fs";

export function cpuListSource() {
 const source = readFileSync(new URL("./linux-cpu-list.ts", import.meta.url), "utf8");
 return new Bun.Transpiler({ loader: "ts" }).transformSync(source.replaceAll("export function", "function"));
}

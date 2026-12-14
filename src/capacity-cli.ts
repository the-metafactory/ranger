import { importCapacity } from "./remote-test/capacity-import.ts";
import { collectCapacity } from "./remote-test/collect-capacity.ts";

const args = process.argv.slice(2);
try {
 if (args.length === 2 && args[0] === "collect") {
  process.stdout.write(JSON.stringify(await collectCapacity(args[1])) + "\n");
 } else if (args.length === 3 && args[0] === "import") {
  try { await importCapacity(args[1], args[2], process.stdin); }
  finally { process.stdin.destroy(); }
 } else throw Error("Invalid arguments");
} catch (error) {
 if (!(error instanceof Error)) throw error;
 process.stderr.write("Capacity operation refused\n");
 process.exitCode = 1;
}

import { expect, test } from "bun:test";
import { PlacementIntentSchema } from "../src/remote-test/placement-intent.ts";

test("explicit placement has one public target, bounded unique lists and no ambiguous overrides", () => {
 const auto = { target: "auto", prefer: ["worker-b", "worker-a"], exclude: ["worker-b"] };
 expect(PlacementIntentSchema.parse(auto)).toEqual(auto);
 expect(PlacementIntentSchema.parse({ target: "worker-a" })).toEqual({ target: "worker-a" });
 for (const entry of [
  {}, { target: "a".repeat(49) }, { target: "Unknown" }, { target: "host.name" }, { target: "worker-a", prefer: [] },
  { target: "worker-a", exclude: ["worker-a"] }, { ...auto, host: "private" },
  { ...auto, prefer: ["auto"] }, { ...auto, exclude: ["auto"] }, { ...auto, prefer: ["worker-a", "worker-a"] },
  { ...auto, exclude: Array.from({ length: 33 }, (_, index) => "w-" + String(index)) },
 ]) expect(PlacementIntentSchema.safeParse(entry).success).toBe(false);
});

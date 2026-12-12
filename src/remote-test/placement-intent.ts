import { z } from "zod";

const id = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const PlacementHandleSchema = id.refine(value => value !== "auto");
const handles = z.array(PlacementHandleSchema).max(32).refine(values => new Set(values).size === values.length);

export const PlacementIntentSchema = z.object({
 target: id, prefer: handles.optional(), exclude: handles.optional(),
}).strict().refine(({ target, prefer, exclude }) =>
 target === "auto" || (prefer === undefined && !exclude?.includes(target)));
export type PlacementIntent = z.infer<typeof PlacementIntentSchema>;

export function placementDigest({ target, prefer = [], exclude = [] }: PlacementIntent) {
 return new Bun.CryptoHasher("sha256").update(JSON.stringify({ target, prefer, exclude })).digest("hex");
}

export function matchesPlacementBrief(body: string | undefined, choice?: PlacementIntent) {
 if (!body?.includes("ranger-placement-v1")) return true;
 return choice !== undefined && body.split("ranger-placement-v1").length === 2 &&
  body.includes(`<!-- ranger-placement-v1: ${placementDigest(choice)} -->`);
}

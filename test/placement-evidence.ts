import { listPlacementObservations, type PlacementRecord } from "../src/remote-test/placement.ts";
import { placementEvidence } from "../src/remote-test/placement-evidence.ts";

export async function observedEvidence(root: string, original: PlacementRecord) {
 const batch = await listPlacementObservations(root, [original]);
 const current = batch?.find(entry => entry.record.sequence === original.sequence);
 if (!current) return { receipt: "unknown" };
 return placementEvidence(root, current.record, current.progress);
}

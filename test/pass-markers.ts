import type { IssueComment } from "../src/forge.ts";
import { ciFixState, recordedCiFixes, recordedProbeFixes } from "../src/implement.ts";

export {
 baseMergeMarker,
 ciFixMarker,
 ciRerunMarker,
 finishFixMarker,
 probeFixMarker,
 probeMarker,
 recordedBaseMerges,
 recordedCiFixes,
 recordedCiReruns,
 recordedFinishFixes,
 recordedProbeFixes,
 recordedProbes,
 recordedReviews,
 reviewMarker,
} from "../src/implement.ts";

export const ciFixStateAt = (comments: IssueComment[], machine: string, head: string) => Promise.resolve(ciFixState(recordedCiFixes(comments, machine), head));
export const probeFixStateAt = (comments: IssueComment[], machine: string, head: string) => Promise.resolve(ciFixState(recordedProbeFixes(comments, machine), head));

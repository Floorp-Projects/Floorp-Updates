import {
  planSnapshotFeed,
  type SnapshotPlanInput,
} from "./snapshot-feed-plan.ts";

export type DaylightPlanInput = SnapshotPlanInput;

export function planDaylightFeed(input: DaylightPlanInput) {
  return planSnapshotFeed(input, "daylight");
}

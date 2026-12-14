import {
  planSnapshotFeed,
  type SnapshotPlanInput,
} from "./snapshot-feed-plan.ts";

export interface StarlightPreviewFeedInput extends SnapshotPlanInput {
  readonly runtimeManifest: Uint8Array;
  readonly approvedRuntimeManifestDigest: string;
}

/** Plan Starlight changes against an offline snapshot and approved input bytes. */
export function planStarlightPreviewFeed(input: StarlightPreviewFeedInput) {
  return planSnapshotFeed(input, "starlight", {
    bytes: input.runtimeManifest,
    digest: input.approvedRuntimeManifestDigest,
  });
}

import { createHash } from "node:crypto";
import {
  advancePublication,
  type CandidateIdentity,
  initialPublicationState,
  placePublicationHold,
  type PublicationEvidence,
} from "./channel-publication-state.ts";
import { canonicalJson } from "./stable-update-v2.ts";
import {
  planStarlightPreviewFeed,
  type StarlightPreviewFeedInput,
} from "./starlight-preview-feed-plan.ts";

const encoder = new TextEncoder();
const BASE = "a".repeat(40);
const COMMITTED = "b".repeat(40);
const FLOORP = "c".repeat(40);
const RUNTIME = "d".repeat(40);
const HOLD_DIGEST = `sha256:${"1".repeat(64)}`;
const RECEIPT = `sha256:${"2".repeat(64)}`;
const BUILD_ID = "20261208175451";
const BUILD_ID_2 = "019afa12-3456-7123-8123-0123456789ab";
const OTHER_BUILD_ID_2 = "019afa12-3456-7123-8123-0123456789ac";
const PATHS = [
  "browser/starlight/Linux/x86_64/update.xml",
  "browser/starlight/Darwin/x86_64/update.xml",
  "browser/starlight/Darwin/aarch64/update.xml",
].sort();

function encode(value: unknown) {
  return encoder.encode(canonicalJson(value));
}

function sha256(value: Uint8Array) {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function eq(actual: unknown, expected: unknown) {
  if (canonicalJson(actual) !== canonicalJson(expected)) {
    throw new Error(
      `expected ${canonicalJson(expected)}, got ${canonicalJson(actual)}`,
    );
  }
}

function rejects(action: () => unknown, message: string) {
  try {
    action();
  } catch (error) {
    if (error instanceof Error && error.message.includes(message)) return;
    throw new Error(`expected ${message}`, { cause: error });
  }
  throw new Error(`expected ${message}`);
}

export function fixture({
  sequence = 8,
  generation = 31,
  head = RUNTIME,
  beta = false,
  epoch = "0.1.0",
} = {}) {
  const identity: CandidateIdentity = {
    channel: "starlight",
    generation,
    candidateId: `starlight-${generation}`,
    sourceCommit: FLOORP,
    inputDigest: sha256(encode({ head, generation })),
  };
  const runtimeTrain = beta ? "nora-beta" : "nora-0.2.0";
  const manifest = {
    schema_version: 1,
    train: beta ? "beta" : "release",
    flavor: "starlight",
    tracking_ref: runtimeTrain,
    update_channel: "starlight",
    runtime: {
      repository: "Floorp-Projects/Floorp-Runtime",
      workflow_path: ".github/workflows/daily-build.yml",
      head_sha: head,
      workflow_run_id: 51999,
      run_attempt: 1,
      expected_build_id: BUILD_ID,
      manifest_artifact: {
        id: 501,
        name: "floorp-runtime-build-manifest-v2",
        digest: sha256(encoder.encode("runtime manifest v2")),
      },
    },
    targets: [
      ["Windows", "x86_64"],
      ["Linux", "x86_64"],
      ["Linux", "aarch64"],
      ["Darwin", "universal"],
    ]
      .map(([platform, arch], index) => ({
        platform,
        arch,
        artifact_id: 601 + index,
        artifact_digest: sha256(encode({ platform, arch, head })),
        observed_build_id: BUILD_ID,
        observed_update_channel: "starlight",
      })),
  };
  const runtimeManifest = encode(manifest);
  const approvedRuntimeManifestDigest = sha256(runtimeManifest);
  const metadata = {
    schemaVersion: 1,
    identity,
    runtime: {
      flavor: "starlight",
      train: runtimeTrain,
      commit: head,
      manifestSha256: approvedRuntimeManifestDigest,
    },
    builds: {
      linux: { buildID: BUILD_ID, buildID2: BUILD_ID_2 },
      mac: { buildID: BUILD_ID, buildID2: BUILD_ID_2 },
    },
    versions: {
      schemaVersion: 1,
      flavor: "starlight",
      machineVersion: `${epoch}-starlight.${sequence}`,
      geckoVersion: beta ? "163.0b3" : "162.0",
      displayVersion: "Floorp Starlight Snapshot 2026-12-09",
      buildDate: "2026-12-09",
      snapshotSequence: String(sequence),
      revision: 1,
      windowsProductVersion: [...epoch.split(".").map(Number), sequence],
    },
  };
  const candidateMetadata = encode(metadata);
  const release = {
    repository: "Floorp-Projects/Floorp",
    sourceCommit: FLOORP,
    id: 300 + generation,
    tag: `starlight-fixture-${sequence}`,
    immutable: true,
  };
  const asset = (key: string, id: number) => {
    const name = `floorp-starlight-${key}-full.mar`;
    const url =
      `https://github.com/${release.repository}/releases/download/${release.tag}/${name}`;
    const body = encoder.encode(`${name}: ${head}:${sequence}`);
    const mar = { name, size: body.byteLength, digest: sha256(body) };
    return {
      signed: { mar },
      observed: {
        artifact: {
          schemaVersion: 1,
          buildID: BUILD_ID,
          buildID2: BUILD_ID_2,
          mar: {
            url,
            size: body.byteLength,
            sha512: createHash("sha512").update(body).digest("hex"),
          },
        },
        releaseAsset: { ...mar, id, url },
        marBody: [body.subarray(0, 3), body.subarray(3)],
      },
    };
  };
  const linux = asset("linux-x86_64", release.id * 10);
  const mac = asset("mac-universal", release.id * 10 + 1);
  const handoff = {
    expectedBaseCommit: BASE,
    approvedTargets: ["linux", "mac"] as const,
    runtimeTrain,
    release: {
      repository: release.repository,
      sourceCommit: FLOORP,
      id: release.id,
      tag: release.tag,
      assetIds: {
        linux: (300 + generation) * 10,
        mac: (300 + generation) * 10 + 1,
      },
    },
    signing: {
      approval_sha256: HOLD_DIGEST,
      receipt_sha256: RECEIPT,
      candidate_metadata_sha256: sha256(candidateMetadata),
      marChannelId: "floorp-starlight",
      targets: { linux: linux.signed, mac: mac.signed },
    },
  };
  const prepare = (prior = initialPublicationState("starlight")) => {
    const steps: PublicationEvidence[] = [
      { stage: "candidate" },
      {
        stage: "pin-merged",
        pinCommit: FLOORP,
        runtimeCommit: head,
        proofDigest: HOLD_DIGEST,
      },
      { stage: "verified", proofDigest: HOLD_DIGEST },
      { stage: "signed", proofDigest: RECEIPT },
      {
        stage: "released",
        releaseId: String(release.id),
        proofDigest: HOLD_DIGEST,
      },
    ];
    return steps.reduce((state, evidence) =>
      advancePublication(state, {
        expectedRevision: state.revision,
        identity,
        evidence,
      }).state, prior);
  };
  const input: StarlightPreviewFeedInput = {
    handoff,
    candidateMetadata,
    release,
    runtimeManifest,
    approvedRuntimeManifestDigest,
    targets: { linux: linux.observed, mac: mac.observed },
    snapshot: {
      checkoutCommit: BASE,
      observedMainCommit: BASE,
      publication: prepare(),
      prior: null,
      files: {},
    },
  };
  return { input, manifest, metadata, prepare, linux, mac, asset };
}

function setCandidate(
  input: StarlightPreviewFeedInput,
  candidate: unknown,
): StarlightPreviewFeedInput {
  const candidateMetadata = encode(candidate);
  return {
    ...input,
    candidateMetadata,
    handoff: {
      ...input.handoff,
      signing: {
        ...input.handoff.signing,
        candidate_metadata_sha256: sha256(candidateMetadata),
      },
    },
  };
}

function publishFixture({ input }: ReturnType<typeof fixture>) {
  const plan = planStarlightPreviewFeed(input);
  const steps: PublicationEvidence[] = [
    {
      stage: "xml-committed",
      baseCommit: BASE,
      observedBaseCommit: BASE,
      parentCommit: BASE,
      updatesCommit: COMMITTED,
      endpointSetDigest: plan.endpointSetDigest,
    },
    {
      stage: "deployed",
      result: "complete",
      updatesCommit: COMMITTED,
      deploymentId: "offline-starlight",
      proofDigest: RECEIPT,
    },
    {
      stage: "publicly-verified",
      result: "complete",
      updatesCommit: COMMITTED,
      deploymentId: "offline-starlight",
      endpointSetDigest: plan.endpointSetDigest,
      proofDigest: RECEIPT,
    },
  ];
  const publication = steps.reduce(
    (state, evidence) =>
      advancePublication(state, {
        expectedRevision: state.revision,
        identity: plan.next.identity,
        evidence,
      }).state,
    input.snapshot.publication,
  );
  return {
    checkoutCommit: COMMITTED,
    observedMainCommit: COMMITTED,
    publication,
    prior: plan.next,
    files: Object.fromEntries(
      plan.writes.map(({ path, xml }) => [path, encoder.encode(xml)]),
    ),
  };
}

Deno.test("Starlight draft writes only its approved Linux and Darwin paths", () => {
  const { input, linux } = fixture();
  const overrides = {
    "browser/stable/Linux/x86_64/update.xml": Deno.readFileSync(
      "browser/stable/Linux/x86_64/update.xml",
    ),
    "browser/daylight/Linux/x86_64/update.xml": encoder.encode(
      "<updates>\r\n</updates>\r\n",
    ),
  };
  const before = Object.fromEntries(
    Object.entries(overrides).map(([path, bytes]) => [path, sha256(bytes)]),
  );
  const plan = planStarlightPreviewFeed({
    ...input,
    snapshot: { ...input.snapshot, files: overrides },
  });
  eq(plan.writes.map(({ path }) => path).sort(), PATHS);
  eq(plan.endpointSha256[PATHS[0]], plan.endpointSha256[PATHS[1]]);
  eq(plan.endpointSetDigest, sha256(encode(plan.endpointSha256)));
  eq(plan.next.machineVersion, "0.1.0-starlight.8");
  eq(plan.expectedStateRevision, 5);
  eq(plan.baseCommit, BASE);
  eq(plan.approvedMars[linux.observed.releaseAsset.url], {
    channel: "starlight",
    size: linux.signed.mar.size,
    sha256: linux.signed.mar.digest,
  });
  const after: Record<string, Uint8Array> = {
    ...overrides,
    ...Object.fromEntries(
      plan.writes.map(({ path, xml }) => [path, encoder.encode(xml)]),
    ),
  };
  eq(
    Object.fromEntries(
      Object.keys(overrides).map((path) => [path, sha256(after[path])]),
    ),
    before,
  );
});

Deno.test("Starlight binds signer approval, exact Runtime sidecar and asset BuildID", () => {
  const { input, manifest, metadata, linux } = fixture();
  rejects(
    () =>
      planStarlightPreviewFeed({
        ...input,
        runtimeManifest: encode({ ...manifest, train: "beta" }),
      }),
    "Runtime manifest digest",
  );
  const badFlavor = encode({ ...manifest, flavor: "daylight" });
  const badFlavorDigest = sha256(badFlavor);
  rejects(() =>
    planStarlightPreviewFeed(setCandidate({
      ...input,
      runtimeManifest: badFlavor,
      approvedRuntimeManifestDigest: badFlavorDigest,
    }, {
      ...metadata,
      runtime: { ...metadata.runtime, manifestSha256: badFlavorDigest },
    })), "Starlight Runtime manifest");
  rejects(() =>
    planStarlightPreviewFeed(setCandidate(input, {
      ...metadata,
      runtime: { ...metadata.runtime, manifestSha256: HOLD_DIGEST },
    })), "Runtime manifest digest");
  rejects(() =>
    planStarlightPreviewFeed({
      ...input,
      handoff: {
        ...input.handoff,
        signing: { ...input.handoff.signing, marChannelId: "floorp-daylight" },
      },
    }), "MAR has the wrong Starlight channel ID");
  rejects(() =>
    planStarlightPreviewFeed({
      ...input,
      targets: {
        ...input.targets,
        linux: {
          ...linux.observed,
          artifact: { ...linux.observed.artifact, buildID: "20261208175452" },
        },
      },
    }), "Runtime BuildID");
});

Deno.test("Starlight rejects partial or mixed Runtime provenance even when its bytes are pinned", () => {
  const { input, manifest, metadata, mac } = fixture();
  for (
    const [changed, error] of [
      [
        { ...manifest, targets: manifest.targets.slice(0, -1) },
        "missing an approved target",
      ],
      [{
        ...manifest,
        targets: [{
          ...manifest.targets[0],
          observed_update_channel: "daylight",
        }, ...manifest.targets.slice(1)],
      }, "Runtime target BuildID or channel"],
      [{
        ...manifest,
        targets: [{
          ...manifest.targets[0],
          artifact_id: manifest.targets[1].artifact_id,
        }, ...manifest.targets.slice(1)],
      }, "duplicate Runtime artifact identity"],
      [{
        ...manifest,
        runtime: { ...manifest.runtime, head_sha: "e".repeat(40) },
      }, "approved workflow or commit"],
    ] as const
  ) {
    const bytes = encode(changed);
    const digest = sha256(bytes);
    const candidate = {
      ...metadata,
      runtime: { ...metadata.runtime, manifestSha256: digest },
    };
    rejects(() =>
      planStarlightPreviewFeed(setCandidate({
        ...input,
        runtimeManifest: bytes,
        approvedRuntimeManifestDigest: digest,
      }, candidate)), error);
  }
  rejects(() =>
    planStarlightPreviewFeed(setCandidate({
      ...input,
      targets: {
        ...input.targets,
        mac: {
          ...mac.observed,
          artifact: { ...mac.observed.artifact, buildID2: OTHER_BUILD_ID_2 },
        },
      },
    }, {
      ...metadata,
      builds: {
        ...metadata.builds,
        mac: { buildID: BUILD_ID, buildID2: OTHER_BUILD_ID_2 },
      },
    })), "same BuildID2");
});

Deno.test("Starlight binds every BuildID2 to separately approved raw metadata", () => {
  const { input, metadata, linux, mac } = fixture();
  const changed = {
    ...input,
    targets: {
      linux: {
        ...linux.observed,
        artifact: { ...linux.observed.artifact, buildID2: OTHER_BUILD_ID_2 },
      },
      mac: {
        ...mac.observed,
        artifact: { ...mac.observed.artifact, buildID2: OTHER_BUILD_ID_2 },
      },
    },
  };
  rejects(() => planStarlightPreviewFeed(changed), "approved build identity");
  rejects(
    () =>
      planStarlightPreviewFeed(setCandidate(input, {
        ...metadata,
        builds: {
          ...metadata.builds,
          linux: { buildID: "20261208175452", buildID2: BUILD_ID_2 },
        },
      })),
    "approved build identity",
  );
  rejects(() =>
    planStarlightPreviewFeed(setCandidate(input, {
      ...metadata,
      builds: { linux: metadata.builds.linux },
    })), "approved builds");
  rejects(() =>
    planStarlightPreviewFeed(setCandidate(input, {
      ...metadata,
      builds: { ...metadata.builds, windows: metadata.builds.linux },
    })), "approved builds");
  rejects(() =>
    planStarlightPreviewFeed({
      ...input,
      targets: {
        ...input.targets,
        linux: {
          ...linux.observed,
          releaseAsset: { ...linux.observed.releaseAsset, id: 987654321 },
        },
      },
    }), "release asset ID differs from the approved ID");
});

Deno.test("Starlight rejects Gecko beta values outside the native comparison range", () => {
  const { input, metadata } = fixture();
  rejects(() =>
    planStarlightPreviewFeed(setCandidate(input, {
      ...metadata,
      versions: { ...metadata.versions, geckoVersion: "163.0b2147483648" },
    })), "Gecko beta sequence exceeds the native comparison range");
});

Deno.test("Starlight enforces its epoch, CAS, hold, complete target set and signed bytes", () => {
  const { input, linux } = fixture();
  rejects(
    () => planStarlightPreviewFeed(fixture({ epoch: "12.21.6" }).input),
    "Starlight epoch",
  );
  rejects(
    () =>
      planStarlightPreviewFeed({
        ...input,
        snapshot: { ...input.snapshot, observedMainCommit: COMMITTED },
      }),
    "base commit",
  );
  const hold = placePublicationHold(input.snapshot.publication, {
    channel: "starlight",
    expectedRevision: 5,
    reason: "offline hold",
    proofDigest: HOLD_DIGEST,
  }).state;
  rejects(
    () =>
      planStarlightPreviewFeed({
        ...input,
        snapshot: { ...input.snapshot, publication: hold },
      }),
    "hold",
  );
  rejects(
    () =>
      planStarlightPreviewFeed({
        ...input,
        targets: { linux: linux.observed },
      }),
    "target inventory",
  );
  rejects(() =>
    planStarlightPreviewFeed({
      ...input,
      snapshot: {
        ...input.snapshot,
        files: {
          "browser/starlight/WINNT/x86_64/update.xml": encoder.encode(
            "<updates/>\n",
          ),
        },
      },
    }), "unplanned Starlight endpoint");
  rejects(() =>
    planStarlightPreviewFeed({
      ...input,
      targets: {
        ...input.targets,
        linux: {
          ...linux.observed,
          marBody: [new Uint8Array(linux.signed.mar.size)],
        },
      },
    }), "MAR SHA-256");
});

Deno.test("Starlight retries identical releases, rejects source respins without a new sequence, and allows pinned beta", () => {
  const original = fixture();
  const snapshot = publishFixture(original);
  const replay = {
    ...original.input,
    handoff: { ...original.input.handoff, expectedBaseCommit: COMMITTED },
    snapshot,
  };
  eq(planStarlightPreviewFeed(replay).writes, []);
  eq(planStarlightPreviewFeed(replay).next, snapshot.prior);
  const promote = (next: ReturnType<typeof fixture>) => ({
    ...next.input,
    handoff: { ...next.input.handoff, expectedBaseCommit: COMMITTED },
    snapshot: { ...snapshot, publication: next.prepare(snapshot.publication) },
  });
  rejects(
    () =>
      planStarlightPreviewFeed(
        promote(fixture({ head: "e".repeat(40), generation: 32 })),
      ),
    "same machine version",
  );
  rejects(
    () =>
      planStarlightPreviewFeed(
        promote(fixture({ sequence: 7, generation: 32 })),
      ),
    "older snapshot sequence",
  );
  eq(
    planStarlightPreviewFeed(
      promote(fixture({ sequence: 9, generation: 32, beta: true })),
    ).next.geckoVersion,
    "163.0b3",
  );
});

Deno.test("Starlight verifies all desktop targets and uses one universal Mac asset", () => {
  const f = fixture();
  const input = f.input;
  const metadata = f.metadata;
  const windows = f.asset("windows-x86_64", 8001);
  const arm = f.asset("linux-aarch64", 8002);
  const expanded = setCandidate(input, {
    ...metadata,
    builds: {
      ...metadata.builds,
      windows: metadata.builds.linux,
      linuxAarch64: metadata.builds.linux,
    },
  });
  const { handoff } = expanded;
  const full = {
    ...expanded,
    handoff: {
      ...handoff,
      approvedTargets: ["windows", "linux", "linuxAarch64", "mac"] as const,
      release: {
        ...handoff.release,
        assetIds: {
          ...handoff.release.assetIds,
          windows: 8001,
          linuxAarch64: 8002,
        },
      },
      signing: {
        ...handoff.signing,
        targets: {
          ...handoff.signing.targets,
          windows: windows.signed,
          linuxAarch64: arm.signed,
        },
      },
    },
    targets: {
      ...expanded.targets,
      windows: windows.observed,
      linuxAarch64: arm.observed,
    },
  };
  const plan = planStarlightPreviewFeed(full);
  const xml = Object.fromEntries(
    plan.writes.map(({ path, xml }) => [path, xml]),
  );
  eq(
    Object.keys(xml).sort(),
    [
      ...PATHS,
      "browser/starlight/WINNT/x86_64/update.xml",
      "browser/starlight/Linux/aarch64/update.xml",
    ].sort(),
  );
  eq(
    xml["browser/starlight/Darwin/x86_64/update.xml"],
    xml["browser/starlight/Darwin/aarch64/update.xml"],
  );
  eq(Object.keys(plan.approvedMars).length, 4);
  eq(
    xml["browser/starlight/WINNT/x86_64/update.xml"].includes(
      windows.observed.releaseAsset.url,
    ),
    true,
  );
  eq(
    xml["browser/starlight/Linux/aarch64/update.xml"].includes(
      arm.observed.releaseAsset.url,
    ),
    true,
  );
  // A correctly hashed ARM MAR, mislabeled as Windows at every handoff, must fail.
  const swapped = f.asset("linux-aarch64", 8001);
  const wrongArm = f.asset("windows-x86_64", 8002);
  const swappedInput = {
    ...full,
    handoff: {
      ...full.handoff,
      signing: {
        ...full.handoff.signing,
        targets: {
          ...full.handoff.signing.targets,
          windows: swapped.signed,
          linuxAarch64: wrongArm.signed,
        },
      },
    },
    targets: {
      ...full.targets,
      windows: swapped.observed,
      linuxAarch64: wrongArm.observed,
    },
  };
  rejects(() => planStarlightPreviewFeed(swappedInput), "signed MAR name");
});

Deno.test("Starlight rejects a different channel's filename even if all asset hashes and URLs agree", () => {
  const f = fixture();
  const input = f.input;
  const current = input.targets.linux!;
  const name = "floorp-daylight-linux-x86_64-full.mar";
  const { releaseAsset: asset } = current;
  const url = asset.url.replace(asset.name, name);
  const artifact = f.linux.observed.artifact;
  const wrong = {
    ...current,
    releaseAsset: { ...asset, name, url },
    artifact: { ...artifact, mar: { ...artifact.mar, url } },
  };
  const signing = input.handoff.signing;
  rejects(() =>
    planStarlightPreviewFeed({
      ...input,
      handoff: {
        ...input.handoff,
        signing: {
          ...signing,
          targets: {
            ...signing.targets,
            linux: { mar: { ...signing.targets.linux!.mar, name } },
          },
        },
      },
      targets: { ...input.targets, linux: wrong },
    }), "signed MAR name");
});

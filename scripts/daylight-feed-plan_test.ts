import { createHash } from "node:crypto";
import {
  advancePublication,
  type CandidateIdentity,
  initialPublicationState,
  placePublicationHold,
  type PublicationEvidence,
} from "./channel-publication-state.ts";
import { planDaylightFeed } from "./daylight-feed-plan.ts";
import machineVersions from "./fixtures/channel-machine-versions.json" with {
  type: "json",
};
import { canonicalJson } from "./stable-update-v2.ts";

const BASE = "a".repeat(40);
const COMMITTED = "b".repeat(40);
const FLOORP = "c".repeat(40);
const RUNTIME = "d".repeat(40);
const APPROVAL = `sha256:${"1".repeat(64)}`;
const RECEIPT = `sha256:${"2".repeat(64)}`;
const BUILD_ID = "20261208175451";
const BUILD_ID_2 = "019afa12-3456-7123-8123-0123456789ab";
const PATHS = [
  "browser/daylight/Linux/x86_64/update.xml",
  "browser/daylight/Darwin/x86_64/update.xml",
  "browser/daylight/Darwin/aarch64/update.xml",
];
const encoder = new TextEncoder();

function encode(value: unknown): Uint8Array {
  return encoder.encode(canonicalJson(value));
}

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function assertEquals(actual: unknown, expected: unknown): void {
  if (canonicalJson(actual) !== canonicalJson(expected)) {
    throw new Error(
      `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertRejects(action: () => unknown, expected: string): void {
  try {
    action();
  } catch (error) {
    if (error instanceof Error && error.message.includes(expected)) return;
    throw new Error(`expected error containing ${expected}`, { cause: error });
  }
  throw new Error(`expected error containing ${expected}`);
}

function fixture({
  sequence = 9,
  generation = 41,
  baseVersion = "12.21.6",
  geckoVersion = "162.0b1",
  runtimeCommit = RUNTIME,
  revision = 1,
} = {}) {
  const identity: CandidateIdentity = {
    channel: "daylight",
    candidateId: `daylight-${generation}`,
    generation,
    sourceCommit: FLOORP,
    inputDigest: sha256(encoder.encode(`${runtimeCommit} ${generation}`)),
  };
  const versions = {
    schemaVersion: 1,
    flavor: "daylight",
    machineVersion: `${baseVersion}-daylight.${sequence}`,
    geckoVersion,
    displayVersion: `Floorp Daylight Snapshot 2026-12-09${
      revision > 1 ? ` (revision ${revision})` : ""
    }`,
    buildDate: "2026-12-09",
    snapshotSequence: String(sequence),
    revision,
    windowsProductVersion: [...baseVersion.split(".").map(Number), sequence],
  };
  const candidate = {
    schemaVersion: 1,
    identity,
    runtime: { flavor: "daylight", train: "nora-beta", commit: runtimeCommit },
    versions,
    builds: {
      linux: { buildID: BUILD_ID, buildID2: BUILD_ID_2 },
      mac: { buildID: BUILD_ID, buildID2: BUILD_ID_2 },
    },
  };
  const release = {
    repository: "Floorp-Projects/Floorp",
    id: 200 + generation,
    tag: `daylight-snapshot-${baseVersion}.${sequence}`,
    sourceCommit: FLOORP,
  };
  const target = (name: string, id: number) => {
    const bytes = encoder.encode(
      `final ${name} MAR for ${runtimeCommit}/${sequence}`,
    );
    const file = { name, size: bytes.length, digest: sha256(bytes) };
    const url =
      `https://github.com/${release.repository}/releases/download/${release.tag}/${name}`;
    return {
      signed: { mar: file },
      asset: {
        artifact: {
          schemaVersion: 1,
          buildID: BUILD_ID,
          buildID2: BUILD_ID_2,
          mar: {
            url,
            size: bytes.length,
            sha512: createHash("sha512").update(bytes).digest("hex"),
          },
        },
        releaseAsset: { id, url, ...file },
        marBody: [bytes.subarray(0, 5), bytes.subarray(5)],
      },
    };
  };
  const linux = target(
    "floorp-daylight-linux-x86_64-full.mar",
    release.id * 10 + 1,
  );
  const mac = target(
    "floorp-daylight-mac-universal-full.mar",
    release.id * 10 + 2,
  );
  const candidateMetadata = encode(candidate);
  const handoff = {
    expectedBaseCommit: BASE,
    approvedTargets: ["linux", "mac"] as const,
    runtimeTrain: "nora-beta",
    release: {
      ...release,
      assetIds: {
        linux: linux.asset.releaseAsset.id,
        mac: mac.asset.releaseAsset.id,
      },
    },
    signing: {
      approval_sha256: APPROVAL,
      receipt_sha256: RECEIPT,
      candidate_metadata_sha256: sha256(candidateMetadata),
      marChannelId: "floorp-daylight",
      targets: { linux: linux.signed, mac: mac.signed },
    },
  };
  return {
    candidate,
    target,
    identity,
    handoff,
    candidateMetadata,
    release: { ...release, immutable: true },
    targets: { linux: linux.asset, mac: mac.asset },
  };
}

type Fixture = ReturnType<typeof fixture>;
type Ledger = ReturnType<typeof initialPublicationState>;
type Input = Parameters<typeof planDaylightFeed>[0];

function step(
  state: Ledger,
  identity: CandidateIdentity,
  evidence: PublicationEvidence,
): Ledger {
  return advancePublication(state, {
    expectedRevision: state.revision,
    identity,
    evidence,
  }).state;
}

function prepared(f: Fixture, previous = initialPublicationState("daylight")) {
  return ([
    { stage: "candidate" },
    {
      stage: "pin-merged",
      pinCommit: FLOORP,
      runtimeCommit: f.candidate.runtime.commit,
      proofDigest: APPROVAL,
    },
    { stage: "verified", proofDigest: APPROVAL },
    { stage: "signed", proofDigest: f.handoff.signing.receipt_sha256 },
    {
      stage: "released",
      releaseId: String(f.release.id),
      proofDigest: APPROVAL,
    },
  ] as const).reduce(
    (state, evidence) => step(state, f.identity, evidence),
    previous,
  );
}

function firstInput(f = fixture()): Input {
  return {
    handoff: f.handoff,
    candidateMetadata: f.candidateMetadata,
    release: f.release,
    targets: f.targets,
    snapshot: {
      checkoutCommit: BASE,
      observedMainCommit: BASE,
      publication: prepared(f),
      prior: null,
      files: {},
    },
  };
}

function published(f: Fixture) {
  const initial = firstInput(f);
  const plan = planDaylightFeed(initial);
  const state = ([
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
      deploymentId: "fixture-deployment",
      proofDigest: RECEIPT,
    },
    {
      stage: "publicly-verified",
      result: "complete",
      updatesCommit: COMMITTED,
      deploymentId: "fixture-deployment",
      endpointSetDigest: plan.endpointSetDigest,
      proofDigest: RECEIPT,
    },
  ] as const).reduce(
    (state, evidence) => step(state, f.identity, evidence),
    initial.snapshot.publication,
  );
  return {
    checkoutCommit: COMMITTED,
    observedMainCommit: COMMITTED,
    files: Object.fromEntries(
      plan.writes.map(({ path, xml }) => [path, encoder.encode(xml)]),
    ),
    publication: state,
    prior: plan.next,
  };
}

function followup(
  next: Fixture,
  previous: ReturnType<typeof published>,
): Input {
  return {
    ...firstInput(next),
    handoff: { ...next.handoff, expectedBaseCommit: COMMITTED },
    snapshot: {
      ...previous,
      publication: prepared(next, previous.publication),
    },
  };
}

function replaceMetadata(input: Input, candidate: unknown): Input {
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

Deno.test("Daylight plan renders the Floorp draft XML contract and leaves Stable and legacy bytes alone", () => {
  const f = fixture();
  const input = firstInput(f);
  const existing = {
    "browser/stable/Linux/x86_64/update.xml": Deno.readFileSync(
      "browser/stable/Linux/x86_64/update.xml",
    ),
    "browser/11.23.0/Linux/x86_64/update.xml": Deno.readFileSync(
      "browser/11.23.0/Linux/x86_64/update.xml",
    ),
    "browser/beta/Linux/x86_64/update.xml": new Uint8Array([0xff, 0x0d, 0x0a]),
  };
  const untouched = Object.fromEntries(
    Object.entries(existing).map(([path, bytes]) => [path, sha256(bytes)]),
  );
  const plan = planDaylightFeed({
    ...input,
    snapshot: { ...input.snapshot, files: existing },
  });
  assertEquals(plan.writes.map(({ path }) => path).sort(), [...PATHS].sort());
  const linux = f.targets.linux.artifact.mar;
  assertEquals(
    plan.writes.find(({ path }) => path === PATHS[0])?.xml,
    `<?xml version="1.0" encoding="UTF-8"?>
<updates>
  <update type="minor" displayVersion="Floorp Daylight Snapshot 2026-12-09" appVersion="162.0b1" platformVersion="162.0b1" buildID="${BUILD_ID}" appVersion2="12.21.6-daylight.9" buildID2="${BUILD_ID_2}">
    <patch type="complete" URL="${linux.url}" size="${linux.size}" hashFunction="sha512" hashValue="${linux.sha512}"/>
  </update>
</updates>
`,
  );
  assertEquals(plan.endpointSha256[PATHS[1]], plan.endpointSha256[PATHS[2]]);
  assertEquals(plan.endpointSetDigest, sha256(encode(plan.endpointSha256)));
  assertEquals(plan.approvedMars[linux.url], {
    channel: "daylight",
    size: linux.size,
    sha256: f.targets.linux.releaseAsset.digest,
  });
  assertEquals(plan.next.identity.generation, 41);
  assertEquals(plan.next.snapshotSequence, "9");
  assertEquals(plan.baseCommit, BASE);
  assertEquals(plan.expectedStateRevision, 5);
  assertEquals(
    Object.fromEntries(
      Object.entries(existing).map(([path, bytes]) => [path, sha256(bytes)]),
    ),
    untouched,
  );
  assertEquals(
    Deno.readFileSync("browser/stable/Linux/x86_64/update.xml"),
    existing["browser/stable/Linux/x86_64/update.xml"],
  );
  assertEquals(
    Deno.readFileSync("browser/11.23.0/Linux/x86_64/update.xml"),
    existing["browser/11.23.0/Linux/x86_64/update.xml"],
  );
});

Deno.test("same machine version is a no-op only for identical input and undrifted committed XML", () => {
  const original = fixture();
  const snapshot = published(original);
  const replay = {
    ...firstInput(original),
    handoff: { ...original.handoff, expectedBaseCommit: COMMITTED },
    snapshot,
  };
  assertEquals(planDaylightFeed(replay).writes, []);
  assertEquals(planDaylightFeed(replay).next, snapshot.prior);
  assertRejects(() =>
    planDaylightFeed({
      ...replay,
      snapshot: {
        ...snapshot,
        files: { ...snapshot.files, [PATHS[0]]: encoder.encode("<updates/>") },
      },
    }), "published XML");
  assertRejects(() =>
    planDaylightFeed(followup(
      fixture({
        sequence: 9,
        generation: 42,
        runtimeCommit: "e".repeat(40),
      }),
      snapshot,
    )), "same machine version");
});

Deno.test("Daylight writer follows the shared base and sequence ordering", async (t) => {
  for (
    const { name, local, remote, comparison } of machineVersions.orderCases
  ) {
    if (comparison === null || !local.includes("-daylight.")) continue;
    await t.step(name, () => {
      const [baseVersion, sequence] = local.split("-daylight.");
      const [remoteBase, remoteSequence] = remote.split("-daylight.");
      const current = fixture({ baseVersion, sequence: Number(sequence) });
      const snapshot = published(current);
      if (comparison === 0) {
        const replay = {
          ...firstInput(current),
          handoff: { ...current.handoff, expectedBaseCommit: COMMITTED },
          snapshot,
        };
        assertEquals(planDaylightFeed(replay).writes, []);
        return;
      }
      const candidate = fixture({
        baseVersion: remoteBase,
        sequence: Number(remoteSequence),
        generation: 42,
      });
      const input = followup(candidate, snapshot);
      if (comparison < 0) {
        assertRejects(
          () => planDaylightFeed(input),
          baseVersion === remoteBase
            ? "older snapshot sequence"
            : "base downgrade",
        );
        return;
      }
      const plan = planDaylightFeed(input);
      assertEquals(plan.next.machineVersion, remote);
      assertEquals(plan.writes.length, PATHS.length);
      assertEquals(plan.next.releaseId === snapshot.prior.releaseId, false);
      assertEquals(candidate.release.tag === current.release.tag, false);
    });
  }
});

Deno.test("same-day Runtime-only respin needs a newer snapshot sequence and accepts unchanged source and Gecko", () => {
  const snapshot = published(fixture());
  const next = fixture({
    sequence: 10,
    generation: 42,
    runtimeCommit: "e".repeat(40),
    revision: 2,
  });
  const plan = planDaylightFeed(followup(next, snapshot));
  assertEquals(plan.writes.length, 3);
  assertEquals(plan.next.snapshotSequence, "10");
  assertEquals(plan.next.geckoVersion, "162.0b1");
  assertEquals(plan.next.identity.sourceCommit, FLOORP);
  assertEquals(
    plan.writes.every(({ xml }) => xml.includes("(revision 2)")),
    true,
  );
});

Deno.test("Gecko beta order, base version and snapshot sequence each reject an independent downgrade", () => {
  const previous = published(fixture({ geckoVersion: "162.0b10" }));
  assertRejects(() =>
    planDaylightFeed(followup(
      fixture({ sequence: 10, generation: 42, geckoVersion: "162.0b9" }),
      previous,
    )), "Gecko downgrade");
  assertRejects(() =>
    planDaylightFeed(followup(
      fixture({
        sequence: 10,
        generation: 42,
        baseVersion: "12.21.5",
        geckoVersion: "163.0b1",
      }),
      previous,
    )), "base downgrade");
  assertRejects(() =>
    planDaylightFeed(followup(
      fixture({
        sequence: 8,
        generation: 42,
        baseVersion: "12.21.6",
        geckoVersion: "163.0b1",
      }),
      previous,
    )), "older snapshot sequence");
  assertRejects(() =>
    planDaylightFeed(followup(
      fixture({
        sequence: 1,
        generation: 42,
        baseVersion: "12.22.0",
        geckoVersion: "162.0b9",
      }),
      previous,
    )), "Gecko downgrade");
  assertEquals(
    planDaylightFeed(followup(
      fixture({ sequence: 10, generation: 42, geckoVersion: "162.0" }),
      previous,
    )).next.geckoVersion,
    "162.0",
  );
  const finalGecko = published(fixture({ geckoVersion: "162.0" }));
  assertRejects(() =>
    planDaylightFeed(followup(
      fixture({ sequence: 10, generation: 42, geckoVersion: "162.0b99999" }),
      finalGecko,
    )), "Gecko downgrade");
});

Deno.test("a Daylight base reset preserves Gecko's ordering of dotted version parts", () => {
  for (
    const [priorGecko, offeredGecko, older] of [
      ["162.0.0b1", "162.0b1", true],
      ["162.0b1", "162.0.0b1", false],
      ["162.0b10", "162.0.0b1", false],
      ["162.0.0b1", "162.0b10", true],
      ["162.0.0b1", "162.0", false],
      ["162.0", "162.0.0b1", true],
      ["162.0.0", "162.0", false],
      ["162.0", "162.0.1b1", false],
    ] as const
  ) {
    const prior = published(fixture({ geckoVersion: priorGecko }));
    const input = followup(
      fixture({
        baseVersion: "12.22.0",
        sequence: 1,
        generation: 42,
        geckoVersion: offeredGecko,
      }),
      prior,
    );
    if (older) {
      assertRejects(() => planDaylightFeed(input), "Gecko downgrade");
    } else {
      assertEquals(planDaylightFeed(input).next.geckoVersion, offeredGecko);
    }
  }
});

Deno.test("Gecko beta sequence must fit the native comparator's signed integer", () => {
  assertEquals(
    planDaylightFeed(firstInput(fixture({ geckoVersion: "162.0b2147483647" })))
      .next.geckoVersion,
    "162.0b2147483647",
  );
  assertRejects(
    () =>
      planDaylightFeed(
        firstInput(fixture({ geckoVersion: "162.0b2147483648" })),
      ),
    "Gecko beta sequence",
  );
});

Deno.test("prior machine version cannot be rewritten independently of verified XML bytes", () => {
  const before = published(fixture({ baseVersion: "12.22.0" }));
  const next = fixture({
    sequence: 10,
    generation: 42,
    baseVersion: "12.21.6",
  });
  assertRejects(
    () =>
      planDaylightFeed(followup(next, {
        ...before,
        prior: { ...before.prior, machineVersion: "12.21.5-daylight.9" },
      })),
    "published XML versions",
  );
  assertRejects(
    () =>
      planDaylightFeed(followup(next, {
        ...before,
        prior: { ...before.prior, releaseId: 303 },
      })),
    "prior release ID",
  );
});

Deno.test("immutable release and asset IDs and both hashes are bound to observed final MAR bytes", () => {
  const f = fixture();
  const input = firstInput(f);
  for (
    const [release, message] of [
      [{ ...f.release, id: 432 }, "release identity"],
      [{ ...f.release, immutable: false }, "immutable"],
      [{ ...f.release, sourceCommit: RUNTIME }, "release identity"],
    ] as const
  ) assertRejects(() => planDaylightFeed({ ...input, release }), message);
  const linux = f.targets.linux;
  for (
    const [changed, message] of [
      [
        { ...linux, releaseAsset: { ...linux.releaseAsset, id: 777 } },
        "asset ID",
      ],
      [
        { ...linux, releaseAsset: { ...linux.releaseAsset, digest: APPROVAL } },
        "signed MAR",
      ],
      [
        { ...linux, marBody: [new Uint8Array(linux.releaseAsset.size)] },
        "MAR SHA-256",
      ],
      [{ ...linux, marBody: [new Uint8Array(1)] }, "MAR size"],
      [{
        ...linux,
        artifact: {
          ...linux.artifact,
          mar: { ...linux.artifact.mar, sha512: "a".repeat(128) },
        },
      }, "MAR SHA-512"],
    ] as const
  ) {
    assertRejects(() =>
      planDaylightFeed({
        ...input,
        targets: { ...f.targets, linux: changed },
      }), message);
  }
});

Deno.test("a first offer binds each observed build identity to the approved candidate", () => {
  const f = fixture();
  const input = firstInput(f);
  const linux = f.targets.linux;
  for (
    const patch of [
      { buildID: "20261209175451" },
      { buildID2: "019afa12-3456-7123-8123-0123456789ac" },
    ]
  ) {
    assertRejects(
      () =>
        planDaylightFeed({
          ...input,
          targets: {
            ...f.targets,
            linux: { ...linux, artifact: { ...linux.artifact, ...patch } },
          },
        }),
      "approved build identity",
    );
  }
  assertRejects(
    () =>
      planDaylightFeed(replaceMetadata(input, {
        ...f.candidate,
        builds: { mac: f.candidate.builds.mac },
      })),
    "approved builds",
  );
  const distinct = { buildID: "20261209175451", buildID2: BUILD_ID_2 };
  const approved = replaceMetadata(input, {
    ...f.candidate,
    builds: { ...f.candidate.builds, linux: distinct },
  });
  const valid = planDaylightFeed({
    ...approved,
    targets: {
      ...f.targets,
      linux: { ...linux, artifact: { ...linux.artifact, ...distinct } },
    },
  });
  assertEquals(
    valid.writes[0].xml.includes(`buildID="${distinct.buildID}"`),
    true,
  );
  assertEquals(valid.writes[1].xml.includes(`buildID="${BUILD_ID}"`), true);
});

Deno.test("Daylight planner rejects hold, changed base, cross-channel input, and stale or partial targets", () => {
  const f = fixture();
  const input = firstInput(f);
  assertRejects(() =>
    planDaylightFeed({
      ...input,
      snapshot: { ...input.snapshot, observedMainCommit: COMMITTED },
    }), "base commit");
  const held = placePublicationHold(input.snapshot.publication, {
    channel: "daylight",
    expectedRevision: 5,
    reason: "Hold Daylight",
    proofDigest: RECEIPT,
  }).state;
  assertRejects(() =>
    planDaylightFeed({
      ...input,
      snapshot: { ...input.snapshot, publication: held },
    }), "hold");
  assertRejects(() =>
    planDaylightFeed(replaceMetadata(input, {
      ...f.candidate,
      versions: { ...f.candidate.versions, flavor: "stable" },
    })), "Daylight versions");
  assertRejects(
    () =>
      planDaylightFeed(replaceMetadata(input, {
        ...f.candidate,
        runtime: { ...f.candidate.runtime, train: "nora-0.2.0" },
      })),
    "Runtime pin",
  );
  assertRejects(() =>
    planDaylightFeed({
      ...input,
      targets: { linux: f.targets.linux },
    }), "target inventory");
  assertRejects(() =>
    planDaylightFeed({
      ...input,
      snapshot: {
        ...input.snapshot,
        files: {
          "browser/daylight/WINNT/x86_64/update.xml": encoder.encode(
            "<updates/>",
          ),
        },
      },
    }), "unplanned Daylight endpoint");
  assertRejects(() =>
    planDaylightFeed({
      ...input,
      handoff: {
        ...input.handoff,
        signing: { ...input.handoff.signing, receipt_sha256: APPROVAL },
      },
    }), "signing receipt");
  assertRejects(() =>
    planDaylightFeed({
      ...input,
      candidateMetadata: encode({ ...f.candidate, unexpected: "mutation" }),
    }), "candidate metadata digest");
});

Deno.test("metadata enforces the canonical sequence and the Windows 16-bit product version", () => {
  const overflow = fixture({ sequence: 65536 });
  assertRejects(() => planDaylightFeed(firstInput(overflow)), "16-bit");
  assertEquals(
    planDaylightFeed(firstInput(fixture({ sequence: 65535 }))).next
      .snapshotSequence,
    "65535",
  );
  const f = fixture();
  assertRejects(() =>
    planDaylightFeed(replaceMetadata(firstInput(f), {
      ...f.candidate,
      versions: { ...f.candidate.versions, snapshotSequence: "09" },
    })), "snapshotSequence");
});

Deno.test("Daylight rejects a release train even if both metadata and handoff select it", () => {
  const f = fixture();
  const input = firstInput(f);
  const metadata = f.candidate;
  const wrong = replaceMetadata(input, {
    ...metadata,
    runtime: { ...metadata.runtime, train: "nora-0.2.0" },
  });
  assertRejects(
    () =>
      planDaylightFeed({
        ...wrong,
        handoff: { ...wrong.handoff, runtimeTrain: "nora-0.2.0" },
      }),
    "Runtime pin",
  );
});

Deno.test("Daylight verifies all desktop targets and uses one universal Mac asset", () => {
  const f = fixture();
  const input = firstInput(f);
  const metadata = f.candidate;
  const windows = f.target("floorp-daylight-windows-x86_64-full.mar", 8001);
  const arm = f.target("floorp-daylight-linux-aarch64-full.mar", 8002);
  const expanded = replaceMetadata(input, {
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
      windows: windows.asset,
      linuxAarch64: arm.asset,
    },
  };
  const plan = planDaylightFeed(full);
  const xml = Object.fromEntries(
    plan.writes.map(({ path, xml }) => [path, xml]),
  );
  assertEquals(
    Object.keys(xml).sort(),
    [
      ...PATHS,
      "browser/daylight/WINNT/x86_64/update.xml",
      "browser/daylight/Linux/aarch64/update.xml",
    ].sort(),
  );
  assertEquals(
    xml["browser/daylight/Darwin/x86_64/update.xml"],
    xml["browser/daylight/Darwin/aarch64/update.xml"],
  );
  assertEquals(Object.keys(plan.approvedMars).length, 4);
  assertEquals(
    xml["browser/daylight/WINNT/x86_64/update.xml"].includes(
      windows.asset.releaseAsset.url,
    ),
    true,
  );
  assertEquals(
    xml["browser/daylight/Linux/aarch64/update.xml"].includes(
      arm.asset.releaseAsset.url,
    ),
    true,
  );
  // A correctly hashed ARM MAR, mislabeled as Windows at every handoff, must fail.
  const swapped = f.target("floorp-daylight-linux-aarch64-full.mar", 8001);
  const wrongArm = f.target("floorp-daylight-windows-x86_64-full.mar", 8002);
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
      windows: swapped.asset,
      linuxAarch64: wrongArm.asset,
    },
  };
  assertRejects(() => planDaylightFeed(swappedInput), "signed MAR name");
});

Deno.test("Daylight rejects a different channel's filename even if all asset hashes and URLs agree", () => {
  const f = fixture();
  const input = firstInput(f);
  const current = input.targets.linux!;
  const name = "floorp-starlight-linux-x86_64-full.mar";
  const { releaseAsset: asset } = current;
  const url = asset.url.replace(asset.name, name);
  const artifact = f.targets.linux.artifact;
  const wrong = {
    ...current,
    releaseAsset: { ...asset, name, url },
    artifact: { ...artifact, mar: { ...artifact.mar, url } },
  };
  const signing = input.handoff.signing;
  assertRejects(() =>
    planDaylightFeed({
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

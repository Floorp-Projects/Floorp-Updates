import { createHash } from "node:crypto";
import {
  advancePublication,
  type CandidateIdentity,
  type ChannelPublicationState,
  initialPublicationState,
  placePublicationHold,
} from "./channel-publication-state.ts";
import {
  type ChannelOperationsInput,
  type DeploymentIdentity,
  evaluateChannelOperations,
  type VerificationObservation,
} from "./check-channel-operations.ts";
import { canonicalJson } from "./stable-update-v2.ts";

const sha = (character: string) => character.repeat(40);
const digest = (character: string) => `sha256:${character.repeat(64)}`;
const ORIGIN = "https://updates.example.test";
const NOW = 10_000;
const SHA = digest("a");

function assertEquals(actual: unknown, expected: unknown): void {
  if (canonicalJson(actual) !== canonicalJson(expected)) {
    throw new Error(
      `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function proof(
  deployment: DeploymentIdentity,
  verifiedAtMs = NOW - 10,
  hold = false,
): VerificationObservation {
  const report = { schemaVersion: 1 as const, ...deployment, hold };
  return {
    report,
    verifiedAtMs,
    proofDigest: `sha256:${
      createHash("sha256").update(canonicalJson(report)).digest("hex")
    }`,
  };
}

function publishedFixture(generation: number, updatesCommit = sha("a")) {
  const identity: CandidateIdentity = {
    channel: "stable",
    generation,
    candidateId: `stable-${generation}`,
    sourceCommit: generation === 7 ? sha("b") : sha("c"),
    inputDigest: digest("1"),
  };
  const deployment: DeploymentIdentity = {
    channel: identity.channel,
    generation,
    updatesCommit,
    deploymentId: `deployment-${generation}`,
    deploymentTarget: "offline-pages",
    publicOrigin: ORIGIN,
    endpointSetDigest: generation === 7 ? digest("2") : digest("3"),
  };
  const verification = proof(deployment);
  let state = initialPublicationState("stable");
  for (
    const evidence of [
      { stage: "candidate" },
      {
        stage: "pin-merged",
        pinCommit: sha("d"),
        runtimeCommit: sha("e"),
        proofDigest: SHA,
      },
      { stage: "verified", proofDigest: SHA },
      { stage: "signed", proofDigest: SHA },
      {
        stage: "released",
        releaseId: `release-${generation}`,
        proofDigest: SHA,
      },
      {
        stage: "xml-committed",
        baseCommit: sha("f"),
        observedBaseCommit: sha("f"),
        parentCommit: sha("f"),
        updatesCommit,
        endpointSetDigest: deployment.endpointSetDigest,
      },
      {
        stage: "deployed",
        result: "complete",
        updatesCommit,
        deploymentId: deployment.deploymentId,
        proofDigest: SHA,
      },
      {
        stage: "publicly-verified",
        result: "complete",
        updatesCommit,
        deploymentId: deployment.deploymentId,
        endpointSetDigest: deployment.endpointSetDigest,
        proofDigest: verification.proofDigest,
      },
    ]
  ) {
    state = advancePublication(state, {
      expectedRevision: state.revision,
      identity,
      evidence,
    }).state;
  }
  return { state, deployment, verification, identity };
}

const policy: ChannelOperationsInput["policy"] = {
  publicOrigin: ORIGIN,
  deploymentTarget: "offline-pages",
  thresholdsMs: {
    upstreamLag: 500,
    upstreamObservation: 200,
    heartbeat: 100,
    normalQueue: 500,
    emergencyQueue: 100,
    publicVerification: 200,
  },
  owners: {
    upstream: { actorId: "upstream-oncall", contact: "fixture-upstream" },
    heartbeat: { actorId: "updates-oncall", contact: "fixture-heartbeat" },
    normalQueue: { actorId: "release-duty", contact: "fixture-queue" },
    emergencyQueue: { actorId: "incident-duty", contact: "fixture-emergency" },
    publication: { actorId: "pages-oncall", contact: "fixture-pages" },
    hold: { actorId: "release-controller", contact: "fixture-hold" },
    resume: { actorId: "approved-resumer", contact: "fixture-resume" },
  },
};

function normalInput(): ChannelOperationsInput {
  const { state, deployment, verification, identity } = publishedFixture(7);
  return {
    asOfMs: NOW,
    policy,
    state,
    deployment,
    publicVerification: verification,
    upstream: {
      observedAtMs: NOW - 10,
      channel: "stable",
      generation: identity.generation,
      sourceCommit: identity.sourceCommit,
      runtimeCommit: sha("e"),
      pinnedCommit: sha("d"),
      eligibleHeadCommit: sha("d"),
      lagSinceMs: null,
    },
    heartbeat: {
      atMs: NOW - 10,
      channel: "stable",
      stateRevision: state.revision,
      deployment,
    },
    queue: [],
    lastHold: null,
    resume: null,
  };
}

function withDeployment(
  input: ChannelOperationsInput,
  deployment: DeploymentIdentity,
  verification = proof(deployment),
): ChannelOperationsInput {
  return {
    ...input,
    deployment,
    publicVerification: verification,
    heartbeat: { ...input.heartbeat!, deployment },
  };
}

function codes(input: ChannelOperationsInput): string[] {
  return evaluateChannelOperations(input).findings.map(({ code }) => code);
}

Deno.test("healthy exact Stable and a verified newer shared Pages snapshot are both fresh", () => {
  const input = normalInput();
  assertEquals(evaluateChannelOperations(input).status, "healthy");
  assertEquals(codes(input), []);
  const laterShared = {
    ...input.deployment!,
    updatesCommit: sha("8"),
    deploymentId: "notifications-later",
  };
  assertEquals(codes(withDeployment(input, laterShared)), []);
  assertEquals(
    codes(withDeployment(input, {
      ...laterShared,
      endpointSetDigest: digest("9"),
    })),
    ["public-verification-invalid"],
  );
});

Deno.test("oldest uncovered upstream change drives lag and is bound to the shipped source SHA", () => {
  const input = normalInput();
  const advanced = {
    ...input.upstream!,
    eligibleHeadCommit: sha("8"),
    lagSinceMs: NOW - 501,
  };
  const lagged = evaluateChannelOperations({ ...input, upstream: advanced });
  assertEquals(lagged.upstreamLagMs, 501);
  assertEquals(lagged.findings[0].code, "upstream-lag");
  assertEquals(lagged.findings[0].contact, "fixture-upstream");
  assertEquals(
    codes({
      ...input,
      upstream: { ...advanced, lagSinceMs: NOW - 500 },
    }),
    [],
  );
  assertEquals(
    codes({
      ...input,
      upstream: { ...advanced, sourceCommit: sha("9") },
    }),
    ["upstream-evidence-invalid"],
  );
  assertEquals(
    codes({
      ...input,
      upstream: { ...advanced, observedAtMs: NOW - 201 },
    }),
    ["upstream-evidence-invalid"],
  );
});

Deno.test("missed heartbeat and mismatched state or deployment are distinct findings", () => {
  const input = normalInput();
  assertEquals(
    codes({
      ...input,
      heartbeat: { ...input.heartbeat!, atMs: NOW - 101 },
    }),
    ["heartbeat-stale"],
  );
  assertEquals(
    codes({
      ...input,
      heartbeat: { ...input.heartbeat!, atMs: NOW + 1 },
    }),
    ["heartbeat-invalid"],
  );
  assertEquals(
    codes({
      ...input,
      heartbeat: { ...input.heartbeat!, stateRevision: 1 },
    }),
    ["heartbeat-invalid"],
  );
  assertEquals(
    codes({
      ...input,
      heartbeat: {
        ...input.heartbeat!,
        deployment: {
          ...input.deployment!,
          deploymentId: "prior-deployment",
        },
      },
    }),
    ["heartbeat-invalid"],
  );
  assertEquals(codes({ ...input, heartbeat: null }), ["heartbeat-missing"]);
});

Deno.test("queue waiting limits and escalation contacts follow supplied priority policy", () => {
  const input = normalInput();
  const pending = {
    channel: "stable" as const,
    generation: 8,
    sourceCommit: sha("c"),
    enqueuedAtMs: NOW - 101,
  };
  const result = evaluateChannelOperations({
    ...input,
    queue: [
      { ...pending, requestId: "normal-8", priority: "normal" },
      { ...pending, requestId: "urgent-8", priority: "emergency" },
      {
        ...pending,
        requestId: "normal-old",
        priority: "normal",
        enqueuedAtMs: NOW - 501,
      },
    ],
  });
  assertEquals(
    result.findings.map(({ code, contact, requestId }) => [
      code,
      contact,
      requestId,
    ]),
    [
      ["queue-wait-exceeded", "fixture-emergency", "urgent-8"],
      ["queue-wait-exceeded", "fixture-queue", "normal-old"],
    ],
  );
  assertEquals(
    codes({
      ...input,
      queue: [{
        ...pending,
        channel: "daylight",
        requestId: "wrong-channel",
        priority: "normal",
      }],
    }),
    ["queue-evidence-invalid"],
  );
});

function heldInput() {
  const input = normalInput();
  const state = placePublicationHold(input.state as ChannelPublicationState, {
    channel: "stable",
    expectedRevision: 8,
    reason: "Offline hold exercise",
    proofDigest: SHA,
  }).state;
  const deployment = {
    ...input.deployment!,
    updatesCommit: sha("7"),
    deploymentId: "hold-7",
    endpointSetDigest: digest("7"),
  };
  return {
    ...withDeployment(
      {
        ...input,
        state,
        heartbeat: { ...input.heartbeat!, stateRevision: state.revision },
      },
      deployment,
      proof(deployment, NOW - 150, true),
    ),
    lastHold: {
      incidentId: "drill-7",
      stateRevision: state.revision,
      heldAtMs: NOW - 180,
      proofDigest: SHA,
      deployment,
    },
  };
}

Deno.test("active hold is visible and only an exact no-offer public proof confirms it", () => {
  const input = heldInput();
  const held = evaluateChannelOperations(input);
  assertEquals(held.status, "held");
  assertEquals(held.resumeStatus, "held");
  assertEquals(held.findings.map(({ code, contact }) => [code, contact]), [
    ["hold-active", "fixture-hold"],
  ]);
  assertEquals(
    codes({ ...input, publicVerification: proof(input.deployment!) }),
    [
      "public-verification-invalid",
      "hold-active",
    ],
  );
});

function resumedInput(): ChannelOperationsInput {
  const input = heldInput();
  const { state, deployment, verification, identity } = publishedFixture(
    8,
    sha("8"),
  );
  const revision = 17;
  return withDeployment(
    {
      ...input,
      state: { ...state, revision },
      upstream: {
        ...input.upstream!,
        generation: identity.generation,
        sourceCommit: identity.sourceCommit,
      },
      heartbeat: { ...input.heartbeat!, stateRevision: revision },
      resume: {
        priorHold: input.lastHold,
        approvedBy: "approved-resumer",
        approvedAtMs: NOW - 100,
        approvalDigest: digest("8"),
        sourceCommit: identity.sourceCommit,
        stateRevision: revision,
        releaseVerification: verification,
      },
    },
    deployment,
    verification,
  );
}

Deno.test("resumption requires approved prior hold and exact newly published release evidence", () => {
  const input = resumedInput();
  assertEquals(evaluateChannelOperations(input).resumeStatus, "verified");
  assertEquals(codes(input), []);
  for (
    const resume of [
      null,
      { ...input.resume!, approvedBy: "other-person" },
      { ...input.resume!, approvedAtMs: NOW },
      { ...input.resume!, stateRevision: input.lastHold!.stateRevision },
      {
        ...input.resume!,
        priorHold: {
          ...input.lastHold!,
          proofDigest: digest("9"),
        },
      },
      {
        ...input.resume!,
        releaseVerification: proof({
          ...input.deployment!,
          deploymentId: "wrong-deployment",
        }),
      },
    ]
  ) {
    assertEquals(codes({ ...input, resume }), ["resume-unverified"]);
  }
  const laterShared = {
    ...input.deployment!,
    updatesCommit: sha("9"),
    deploymentId: "later-flasco",
  };
  assertEquals(
    evaluateChannelOperations(withDeployment(input, laterShared)).resumeStatus,
    "verified",
  );
});

Deno.test("policy and verification clock are supplied explicitly", () => {
  const input = normalInput();
  const invalid = {
    ...input,
    policy: {
      ...policy,
      thresholdsMs: { ...policy.thresholdsMs, heartbeat: 0 },
    },
  };
  try {
    evaluateChannelOperations(invalid);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("heartbeat")) {
      throw error;
    }
    assertEquals(
      codes({
        ...input,
        publicVerification: proof(input.deployment!, NOW - 201),
      }),
      [
        "public-verification-invalid",
      ],
    );
    return;
  }
  throw new Error("missing or invalid heartbeat threshold was accepted");
});

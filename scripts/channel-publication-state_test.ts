import {
  advancePublication,
  type CandidateIdentity,
  type ChannelPublicationState,
  initialPublicationState,
  parsePublicationState,
  placePublicationHold,
  type PublicationEvidence,
} from "./channel-publication-state.ts";

const FLOORP_COMMIT = "a".repeat(40);
const PIN_COMMIT = "b".repeat(40);
const RUNTIME_COMMIT = "c".repeat(40);
const BASE_COMMIT = "d".repeat(40);
const XML_COMMIT = "e".repeat(40);
const UNRELATED_COMMIT = "f".repeat(40);
const NEXT_XML_COMMIT = "9".repeat(40);
const INPUT_DIGEST = `sha256:${"1".repeat(64)}`;
const PROOF_DIGEST = `sha256:${"2".repeat(64)}`;
const ENDPOINT_SET_DIGEST = `sha256:${"3".repeat(64)}`;
const DEPLOYMENT_ID = "deployment-5";

const stable: CandidateIdentity = {
  channel: "stable",
  generation: 7,
  candidateId: "stable-candidate-7",
  inputDigest: INPUT_DIGEST,
  sourceCommit: FLOORP_COMMIT,
};

const candidate = { stage: "candidate" } as const;
const mergedPin = {
  stage: "pin-merged",
  pinCommit: PIN_COMMIT,
  runtimeCommit: RUNTIME_COMMIT,
  proofDigest: PROOF_DIGEST,
} as const;
const verified = { stage: "verified", proofDigest: PROOF_DIGEST } as const;
const signed = { stage: "signed", proofDigest: PROOF_DIGEST } as const;
const released = {
  stage: "released",
  releaseId: "release-7",
  proofDigest: PROOF_DIGEST,
} as const;
const xmlCommit = {
  stage: "xml-committed",
  baseCommit: BASE_COMMIT,
  observedBaseCommit: BASE_COMMIT,
  parentCommit: BASE_COMMIT,
  updatesCommit: XML_COMMIT,
  endpointSetDigest: ENDPOINT_SET_DIGEST,
} as const;
const deployed = {
  stage: "deployed",
  result: "complete",
  updatesCommit: XML_COMMIT,
  deploymentId: DEPLOYMENT_ID,
  proofDigest: PROOF_DIGEST,
} as const;
const publiclyVerified = {
  stage: "publicly-verified",
  result: "complete",
  updatesCommit: XML_COMMIT,
  deploymentId: DEPLOYMENT_ID,
  endpointSetDigest: ENDPOINT_SET_DIGEST,
  proofDigest: PROOF_DIGEST,
} as const;

const evidence: readonly PublicationEvidence[] = [
  candidate,
  mergedPin,
  verified,
  signed,
  released,
  xmlCommit,
  deployed,
  publiclyVerified,
];

function assertEquals(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

function assertRejects(action: () => unknown, errorText: string): void {
  try {
    action();
  } catch (error) {
    if (error instanceof Error && error.message.includes(errorText)) return;
    throw new Error(`expected rejection containing "${errorText}"`, {
      cause: error,
    });
  }
  throw new Error(`expected rejection containing "${errorText}"`);
}

function advance(
  state: ChannelPublicationState,
  step: PublicationEvidence,
  identity = stable,
) {
  return advancePublication(state, {
    expectedRevision: state.revision,
    identity,
    evidence: step,
  });
}

function advanceThrough(count: number, identity = stable) {
  let state = initialPublicationState(identity.channel);
  for (const step of evidence.slice(0, count)) {
    state = advance(state, step, identity).state;
  }
  return state;
}

Deno.test("a candidate reaches published only after all eight recorded stages", () => {
  const deployedState = advanceThrough(7);
  assertEquals(deployedState.published, null);
  assertEquals(deployedState.active?.steps.map(({ stage }) => stage), [
    "candidate",
    "pin-merged",
    "verified",
    "signed",
    "released",
    "xml-committed",
    "deployed",
  ]);

  const { state, changed } = advance(deployedState, publiclyVerified);
  assertEquals(changed, true);
  assertEquals(state.schemaVersion, 1);
  assertEquals(state.revision, 8);
  assertEquals(state.active, null);
  assertEquals(state.published?.identity, stable);
  assertEquals(state.published?.steps.at(-1), publiclyVerified);
  assertEquals(parsePublicationState(JSON.parse(JSON.stringify(state))), state);
  assertEquals(deployedState.published, null);
});

Deno.test("a stage can neither skip nor move backwards", () => {
  const registered = advanceThrough(1);
  assertRejects(() => advance(registered, verified), "expected pin-merged");
  const signedState = advanceThrough(4);
  assertRejects(() => advance(signedState, verified), "expected released");
});

Deno.test("every stage is bound to exact generation, candidate, input digest and source commit", () => {
  const state = advanceThrough(1);
  for (
    const identity of [
      { ...stable, generation: 8 },
      { ...stable, candidateId: "other" },
      { ...stable, inputDigest: PROOF_DIGEST },
      { ...stable, sourceCommit: UNRELATED_COMMIT },
    ]
  ) {
    assertRejects(
      () => advance(state, mergedPin, identity),
      "candidate identity",
    );
  }
  assertRejects(
    () => advance(state, candidate, { ...stable, inputDigest: PROOF_DIGEST }),
    "generation",
  );
});

Deno.test("each channel owns an independent generation and hold", () => {
  const stableState = advanceThrough(1);
  const stopped = placePublicationHold(stableState, {
    channel: "stable",
    expectedRevision: 1,
    reason: "Hold for verification",
    proofDigest: PROOF_DIGEST,
  }).state;
  for (const channel of ["daylight", "starlight"] as const) {
    const identity = { ...stable, channel };
    const empty = initialPublicationState(channel);
    assertRejects(() => advance(empty, candidate), "channel");
    assertEquals(
      advance(empty, candidate, identity).state.active?.identity,
      identity,
    );
    assertRejects(() => advance(stopped, candidate, identity), "channel");
  }
});

Deno.test("compare-and-swap rejects a competing command and permits the exact retry", () => {
  const first = initialPublicationState("stable");
  const request = {
    expectedRevision: 0,
    identity: stable,
    evidence: candidate,
  };
  const started = advancePublication(first, request).state;
  assertEquals(advancePublication(started, request), {
    changed: false,
    state: started,
  });
  assertRejects(
    () =>
      advancePublication(started, {
        ...request,
        identity: { ...stable, generation: 8 },
      }),
    "revision",
  );
  const pinned = advance(started, mergedPin).state;
  assertRejects(() => advancePublication(pinned, request), "revision");
});

Deno.test("a later generation supersedes pre-commit work and permanently rejects the old run", () => {
  const releasedState = advanceThrough(5);
  const next = { ...stable, generation: 8, candidateId: "stable-candidate-8" };
  const superseded = advance(releasedState, candidate, next).state;
  assertEquals(superseded.active?.identity, next);
  assertRejects(() => advance(superseded, xmlCommit), "candidate identity");
  assertRejects(() => advance(superseded, candidate), "generation");
  assertRejects(() => advance(advanceThrough(6), candidate, next), "reconcile");
});

Deno.test("XML commit records the observed base and rejects base SHA drift", () => {
  const state = advanceThrough(5);
  assertRejects(
    () =>
      advance(state, { ...xmlCommit, observedBaseCommit: UNRELATED_COMMIT }),
    "base commit",
  );
  assertRejects(
    () => advance(state, { ...xmlCommit, parentCommit: UNRELATED_COMMIT }),
    "parent commit",
  );
  assertRejects(
    () => advance(state, { ...xmlCommit, updatesCommit: BASE_COMMIT }),
    "distinct",
  );
  assertEquals(advance(state, xmlCommit).state.active?.steps.at(-1), xmlCommit);
});

Deno.test("a partial or unrelated deployment leaves the XML commit eligible for exact reconciliation", () => {
  const state = advanceThrough(6);
  for (const result of ["partial", "failed"]) {
    assertRejects(
      () =>
        advancePublication(state, {
          expectedRevision: 6,
          identity: stable,
          evidence: { ...deployed, result },
        }),
      "complete",
    );
  }
  assertRejects(
    () => advance(state, { ...deployed, updatesCommit: UNRELATED_COMMIT }),
    "updates commit",
  );
  const reconciled = advance(state, deployed).state;
  assertEquals(reconciled.revision, 7);
  assertEquals(reconciled.active?.steps.at(-1), deployed);
  assertEquals(reconciled.published, null);
});

Deno.test("public confirmation must match the exact current deployment and complete endpoint set", () => {
  const state = advanceThrough(7);
  assertRejects(
    () =>
      advance(state, { ...publiclyVerified, updatesCommit: UNRELATED_COMMIT }),
    "updates commit",
  );
  assertRejects(
    () =>
      advance(state, { ...publiclyVerified, deploymentId: "stale-deployment" }),
    "deployment ID",
  );
  assertRejects(
    () =>
      advance(state, { ...publiclyVerified, endpointSetDigest: PROOF_DIGEST }),
    "endpoint set",
  );
  assertRejects(
    () =>
      advancePublication(state, {
        expectedRevision: 7,
        identity: stable,
        evidence: { ...publiclyVerified, result: "partial" },
      }),
    "complete",
  );
  const request = {
    expectedRevision: 7,
    identity: stable,
    evidence: publiclyVerified,
  };
  const ready = advancePublication(state, request).state;
  assertEquals(advancePublication(ready, request), {
    changed: false,
    state: ready,
  });
});

Deno.test("new in-flight work keeps the last confirmed generation visible until exact publication", () => {
  const previous = advanceThrough(8);
  const next = { ...stable, generation: 8, candidateId: "stable-candidate-8" };
  const releasedState = evidence.slice(0, 5).reduce(
    (state, step) => advance(state, step, next).state,
    previous,
  );
  assertRejects(
    () => advance(releasedState, xmlCommit, next),
    "previously published commit",
  );
  const committed = advance(
    releasedState,
    {
      ...xmlCommit,
      baseCommit: XML_COMMIT,
      observedBaseCommit: XML_COMMIT,
      parentCommit: XML_COMMIT,
      updatesCommit: NEXT_XML_COMMIT,
    },
    next,
  ).state;
  const during = advance(
    committed,
    {
      ...deployed,
      updatesCommit: NEXT_XML_COMMIT,
      deploymentId: "deployment-6",
    },
    next,
  ).state;
  assertEquals(during.published?.identity, stable);
  assertEquals(during.active?.identity, next);
  assertEquals(
    advance(
      during,
      {
        ...publiclyVerified,
        updatesCommit: NEXT_XML_COMMIT,
        deploymentId: "deployment-6",
      },
      next,
    ).state.published?.identity,
    next,
  );
});

Deno.test("hold is latched through serialization and rejects normal advance, retry and clear", () => {
  const state = advanceThrough(7);
  const request = {
    channel: "stable",
    expectedRevision: 7,
    reason: "Stop pending an operator review",
    proofDigest: PROOF_DIGEST,
  };
  const held = placePublicationHold(state, request).state;
  assertEquals(held.revision, 8);
  assertEquals(held.hold, {
    reason: request.reason,
    proofDigest: PROOF_DIGEST,
  });
  assertEquals(placePublicationHold(held, request), {
    changed: false,
    state: held,
  });
  assertRejects(() =>
    placePublicationHold(held, {
      ...request,
      expectedRevision: 8,
      reason: "Replace the hold",
    }), "hold");
  const reloaded = parsePublicationState(JSON.parse(JSON.stringify(held)));
  assertRejects(() => advance(reloaded, publiclyVerified), "hold");
  assertRejects(() =>
    advance(reloaded, candidate, {
      ...stable,
      generation: 8,
    }), "hold");
  assertRejects(() =>
    advancePublication(reloaded, {
      expectedRevision: 6,
      identity: stable,
      evidence: deployed,
    }), "hold");
  assertRejects(() =>
    advancePublication(reloaded, {
      expectedRevision: 8,
      identity: stable,
      evidence: { stage: "clear-hold" },
    }), "stage");
});

Deno.test("state and event inputs use a closed versioned schema", () => {
  const state = advanceThrough(1);
  for (
    const corrupt of [
      { ...state, schemaVersion: 2 },
      { ...state, unexpected: true },
      { ...state, revision: -1 },
      { ...state, active: { identity: stable, steps: [candidate, verified] } },
      {
        ...state,
        active: {
          identity: { ...stable, sourceCommit: "abc" },
          steps: [candidate],
        },
      },
      {
        ...state,
        active: {
          identity: { ...stable, channel: "daylight" },
          steps: [candidate],
        },
      },
    ]
  ) assertRejects(() => parsePublicationState(corrupt), "state");
  assertRejects(() =>
    advancePublication(state, {
      expectedRevision: 1,
      identity: stable,
      evidence: { ...mergedPin, unknownClaim: true },
    }), "fields");
  assertRejects(() =>
    advancePublication(state, {
      expectedRevision: 1,
      identity: stable,
      evidence: { ...mergedPin, pinCommit: "refs/heads/main" },
    }), "commit");
  assertRejects(() =>
    advancePublication(state, {
      expectedRevision: 1,
      identity: stable,
      evidence: { ...mergedPin, pinCommit: "0".repeat(40) },
    }), "commit");
});

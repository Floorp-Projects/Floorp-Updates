export type PublicationChannel = "stable" | "daylight" | "starlight";

export interface CandidateIdentity {
  readonly channel: PublicationChannel;
  readonly generation: number;
  readonly candidateId: string;
  readonly inputDigest: string;
  readonly sourceCommit: string;
}

export type PublicationEvidence =
  | Readonly<{ stage: "candidate" }>
  | Readonly<{
    stage: "pin-merged";
    pinCommit: string;
    runtimeCommit: string;
    proofDigest: string;
  }>
  | Readonly<{ stage: "verified" | "signed"; proofDigest: string }>
  | Readonly<{ stage: "released"; releaseId: string; proofDigest: string }>
  | Readonly<{
    stage: "xml-committed";
    baseCommit: string;
    observedBaseCommit: string;
    parentCommit: string;
    updatesCommit: string;
    endpointSetDigest: string;
  }>
  | Readonly<{
    stage: "deployed";
    result: "complete";
    updatesCommit: string;
    deploymentId: string;
    proofDigest: string;
  }>
  | Readonly<{
    stage: "publicly-verified";
    result: "complete";
    updatesCommit: string;
    deploymentId: string;
    endpointSetDigest: string;
    proofDigest: string;
  }>;

interface PublicationGeneration {
  readonly identity: CandidateIdentity;
  readonly steps: readonly PublicationEvidence[];
}

interface PublicationHold {
  readonly reason: string;
  readonly proofDigest: string;
}

export interface ChannelPublicationState {
  readonly schemaVersion: 1;
  readonly channel: PublicationChannel;
  readonly revision: number;
  readonly active: PublicationGeneration | null;
  readonly published: PublicationGeneration | null;
  readonly hold: PublicationHold | null;
}

interface PublicationCommand {
  readonly expectedRevision: number;
  readonly identity: CandidateIdentity;
  readonly evidence: PublicationEvidence;
}

interface HoldCommand extends PublicationHold {
  readonly channel: PublicationChannel;
  readonly expectedRevision: number;
}

export interface PublicationTransition {
  readonly changed: boolean;
  readonly state: ChannelPublicationState;
}

const STAGES: readonly PublicationEvidence["stage"][] = [
  "candidate",
  "pin-merged",
  "verified",
  "signed",
  "released",
  "xml-committed",
  "deployed",
  "publicly-verified",
];

type Rule = readonly [(value: unknown) => boolean, string];
const channel: Rule = [
  (value) =>
    value === "stable" || value === "daylight" || value === "starlight",
  "a known channel",
];
const revision: Rule = [
  (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
  "a nonnegative safe integer",
];
const generation: Rule = [
  (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
  "a positive safe integer",
];
const digest: Rule = [
  (value) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value),
  "a SHA-256 digest",
];
const commit: Rule = [
  (value) =>
    typeof value === "string" && /^[0-9a-f]{40}$/u.test(value) &&
    value !== "0".repeat(40),
  "a full lowercase Git commit SHA",
];
const nonempty: Rule = [
  (value) =>
    typeof value === "string" && value.length > 0 && value.trim() === value,
  "a nonempty string with no leading or trailing whitespace",
];
const complete: Rule = [(value) => value === "complete", "complete"];

const HOLD_FIELDS = { reason: nonempty, proofDigest: digest };
const IDENTITY_FIELDS = {
  channel,
  generation,
  candidateId: nonempty,
  inputDigest: digest,
  sourceCommit: commit,
};
const EVIDENCE_FIELDS = {
  "candidate": {},
  "pin-merged": {
    pinCommit: commit,
    runtimeCommit: commit,
    proofDigest: digest,
  },
  "verified": { proofDigest: digest },
  "signed": { proofDigest: digest },
  "released": { releaseId: nonempty, proofDigest: digest },
  "xml-committed": {
    baseCommit: commit,
    observedBaseCommit: commit,
    parentCommit: commit,
    updatesCommit: commit,
    endpointSetDigest: digest,
  },
  "deployed": {
    result: complete,
    updatesCommit: commit,
    deploymentId: nonempty,
    proofDigest: digest,
  },
  "publicly-verified": {
    result: complete,
    updatesCommit: commit,
    deploymentId: nonempty,
    endpointSetDigest: digest,
    proofDigest: digest,
  },
} satisfies Record<PublicationEvidence["stage"], Record<string, Rule>>;

function fail(message: string): never {
  throw new Error(message);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function checkFields(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  if (
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  ) fail(`${label} has unexpected or missing fields`);
}

function check(
  value: unknown,
  [matches, description]: Rule,
  label: string,
): void {
  if (!matches(value)) fail(`${label} must be ${description}`);
}

function checkRules(
  value: Record<string, unknown>,
  fields: Record<string, Rule>,
  label: string,
): void {
  for (const [key, rule] of Object.entries(fields)) {
    check(value[key], rule, `${label}.${key}`);
  }
}

function checkIdentity(value: unknown, label: string): void {
  const identity = record(value, label);
  checkFields(identity, Object.keys(IDENTITY_FIELDS), label);
  checkRules(identity, IDENTITY_FIELDS, label);
}

function readEvidence(value: unknown, label: string): PublicationEvidence {
  const evidence = record(value, label);
  const stage = STAGES.find((stage) => stage === evidence.stage);
  if (stage === undefined) fail(`${label}.stage is unknown`);
  const fields = EVIDENCE_FIELDS[stage];
  checkFields(evidence, ["stage", ...Object.keys(fields)], label);
  checkRules(evidence, fields, label);
  return value as PublicationEvidence;
}

function checkEvidenceLinks(
  steps: readonly PublicationEvidence[],
  evidence: PublicationEvidence,
  label: string,
): void {
  if (evidence.stage === "xml-committed") {
    if (evidence.baseCommit !== evidence.observedBaseCommit) {
      fail(
        `${label} observed base commit differs from the planned base commit`,
      );
    }
    if (evidence.baseCommit !== evidence.parentCommit) {
      fail(`${label} parent commit differs from the planned base commit`);
    }
    if (evidence.baseCommit === evidence.updatesCommit) {
      fail(`${label} updates commit must be distinct from the base commit`);
    }
  }
  if (evidence.stage === "deployed" || evidence.stage === "publicly-verified") {
    const xml = steps.find((step) => step.stage === "xml-committed");
    if (xml === undefined || xml.updatesCommit !== evidence.updatesCommit) {
      fail(`${label} updates commit differs from the recorded XML commit`);
    }
    if (evidence.stage === "publicly-verified") {
      const deployment = steps.find((step) => step.stage === "deployed");
      if (
        deployment === undefined ||
        deployment.deploymentId !== evidence.deploymentId
      ) fail(`${label} deployment ID differs from the recorded deployment`);
      if (xml.endpointSetDigest !== evidence.endpointSetDigest) {
        fail(
          `${label} endpoint set differs from the recorded XML endpoint set`,
        );
      }
    }
  }
}

function readGeneration(
  value: unknown,
  channel: PublicationChannel,
  published: boolean,
  label: string,
): PublicationGeneration | null {
  if (value === null) return null;
  const stored = record(value, label);
  checkFields(stored, ["identity", "steps"], label);
  checkIdentity(stored.identity, `${label}.identity`);
  const identity = stored.identity as CandidateIdentity;
  if (identity.channel !== channel) fail(`${label} has the wrong channel`);
  if (
    !Array.isArray(stored.steps) || stored.steps.length === 0 ||
    stored.steps.length > STAGES.length ||
    published !== (stored.steps.length === STAGES.length)
  ) fail(`${label} has an invalid stage count`);
  const steps: PublicationEvidence[] = [];
  for (const [index, rawEvidence] of stored.steps.entries()) {
    const evidence = readEvidence(rawEvidence, `${label}.steps[${index}]`);
    if (evidence.stage !== STAGES[index]) {
      fail(`${label} has an invalid stage order`);
    }
    checkEvidenceLinks(steps, evidence, label);
    steps.push(evidence);
  }
  return { identity, steps };
}

function checkUnpublishedXmlCommit(
  evidence: PublicationEvidence | undefined,
  published: PublicationGeneration | null,
): void {
  const confirmation = published?.steps.at(-1);
  if (
    evidence?.stage === "xml-committed" &&
    confirmation?.stage === "publicly-verified" &&
    evidence.updatesCommit === confirmation.updatesCommit
  ) fail("cannot reuse a previously published commit for a new generation");
}

export function initialPublicationState(
  publicationChannel: PublicationChannel,
): ChannelPublicationState {
  check(publicationChannel, channel, "state.channel");
  return {
    schemaVersion: 1,
    channel: publicationChannel,
    revision: 0,
    active: null,
    published: null,
    hold: null,
  };
}

export function parsePublicationState(value: unknown): ChannelPublicationState {
  const state = record(value, "state");
  checkFields(state, [
    "schemaVersion",
    "channel",
    "revision",
    "active",
    "published",
    "hold",
  ], "state");
  if (state.schemaVersion !== 1) fail("state schema version is unsupported");
  check(state.channel, channel, "state.channel");
  check(state.revision, revision, "state.revision");
  const publicationChannel = state.channel as PublicationChannel;
  const active = readGeneration(
    state.active,
    publicationChannel,
    false,
    "state.active",
  );
  const published = readGeneration(
    state.published,
    publicationChannel,
    true,
    "state.published",
  );
  if (
    active && published &&
    active.identity.generation <= published.identity.generation
  ) {
    fail("state.active generation must be newer than the published generation");
  }
  checkUnpublishedXmlCommit(
    active?.steps.find((step) => step.stage === "xml-committed"),
    published,
  );
  if (state.hold !== null) {
    const hold = record(state.hold, "state.hold");
    checkFields(hold, Object.keys(HOLD_FIELDS), "state.hold");
    checkRules(hold, HOLD_FIELDS, "state.hold");
  }
  const minimumRevision = (active?.steps.length ?? 0) +
    (published?.steps.length ?? 0) + Number(state.hold !== null);
  if (
    (state.revision as number) < minimumRevision ||
    (minimumRevision === 0 && state.revision !== 0)
  ) fail("state revision does not match its history");
  return value as ChannelPublicationState;
}

function sameRecord(left: object, right: object): boolean {
  const entries = Object.entries(left);
  return Object.keys(right).length === entries.length &&
    entries.every(([key, value]) =>
      Object.hasOwn(right, key) && Reflect.get(right, key) === value
    );
}

function nextRevision(current: ChannelPublicationState): number {
  if (current.revision === Number.MAX_SAFE_INTEGER) {
    fail("state revision is exhausted");
  }
  return current.revision + 1;
}

/**
 * Evaluate a writer's request without changing stored state or Git refs.
 * The caller must persist a changed result by CAS on the same state revision.
 * For the XML commit it must also enforce the observed parent at the ref write.
 */
export function advancePublication(
  current: ChannelPublicationState,
  request: unknown,
): PublicationTransition {
  const state = parsePublicationState(current);
  const raw = record(request, "publication request");
  checkFields(
    raw,
    ["expectedRevision", "identity", "evidence"],
    "publication request",
  );
  check(raw.expectedRevision, revision, "expected revision");
  checkIdentity(raw.identity, "candidate identity");
  readEvidence(raw.evidence, "evidence");
  const { expectedRevision, identity, evidence } =
    request as PublicationCommand;
  if (identity.channel !== state.channel) {
    fail("candidate belongs to another channel");
  }
  if (state.hold !== null) fail("channel is on hold");

  const latest = state.active ?? state.published;
  if (expectedRevision !== state.revision) {
    const lastStep = latest?.steps.at(-1);
    if (
      expectedRevision === state.revision - 1 &&
      latest && lastStep &&
      sameRecord(identity, latest.identity) && sameRecord(evidence, lastStep)
    ) return { changed: false, state };
    fail("stale state revision");
  }

  let next: PublicationGeneration;
  if (evidence.stage === "candidate") {
    if (latest && identity.generation <= latest.identity.generation) {
      fail("new candidate requires a newer generation");
    }
    if (state.active?.steps.some((step) => step.stage === "xml-committed")) {
      fail(
        "reconcile the active XML commit before starting another generation",
      );
    }
    next = { identity: { ...identity }, steps: [{ ...evidence }] };
  } else {
    const active = state.active;
    if (!active || !sameRecord(identity, active.identity)) {
      fail("candidate identity does not match the active generation");
    }
    const expectedStage = STAGES[active.steps.length];
    if (evidence.stage !== expectedStage) {
      fail(`expected ${expectedStage} stage`);
    }
    checkEvidenceLinks(active.steps, evidence, "evidence");
    checkUnpublishedXmlCommit(evidence, state.published);
    next = {
      identity: active.identity,
      steps: [...active.steps, { ...evidence }],
    };
  }

  const published = evidence.stage === "publicly-verified";
  return {
    changed: true,
    state: {
      ...state,
      revision: nextRevision(state),
      active: published ? null : next,
      published: published ? next : state.published,
    },
  };
}

/** Latch a channel hold using the same revision CAS as the writer. */
export function placePublicationHold(
  current: ChannelPublicationState,
  request: unknown,
): PublicationTransition {
  const state = parsePublicationState(current);
  const raw = record(request, "hold request");
  checkFields(
    raw,
    ["channel", "expectedRevision", ...Object.keys(HOLD_FIELDS)],
    "hold request",
  );
  checkRules(
    raw,
    { ...HOLD_FIELDS, channel, expectedRevision: revision },
    "hold request",
  );
  const command = request as HoldCommand;
  if (command.channel !== state.channel) {
    fail("hold belongs to another channel");
  }
  const hold = { reason: command.reason, proofDigest: command.proofDigest };
  if (
    state.hold !== null && command.expectedRevision === state.revision - 1 &&
    sameRecord(hold, state.hold)
  ) return { changed: false, state };
  if (command.expectedRevision !== state.revision) fail("stale state revision");
  if (state.hold !== null) fail("channel is already on hold");
  return {
    changed: true,
    state: { ...state, revision: nextRevision(state), hold },
  };
}

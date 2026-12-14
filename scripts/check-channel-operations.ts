import { createHash } from "node:crypto";
import {
  parsePublicationState,
  type PublicationChannel,
} from "./channel-publication-state.ts";
import { canonicalJson } from "./stable-update-v2.ts";

export interface DeploymentIdentity {
  readonly channel: PublicationChannel;
  readonly generation: number;
  readonly updatesCommit: string;
  readonly deploymentId: string;
  readonly deploymentTarget: string;
  readonly publicOrigin: string;
  readonly endpointSetDigest: string;
}

export interface VerificationObservation {
  readonly report: DeploymentIdentity & {
    readonly [key: string]: unknown;
    readonly schemaVersion: 1;
    readonly hold: boolean;
  };
  readonly proofDigest: string;
  readonly verifiedAtMs: number;
}

const THRESHOLD_KEYS = [
  "upstreamLag",
  "upstreamObservation",
  "heartbeat",
  "normalQueue",
  "emergencyQueue",
  "publicVerification",
] as const;
const OWNER_KEYS = [
  "upstream",
  "heartbeat",
  "normalQueue",
  "emergencyQueue",
  "publication",
  "hold",
  "resume",
] as const;
type OwnerKey = typeof OWNER_KEYS[number];

interface OperationsPolicy {
  readonly publicOrigin: string;
  readonly deploymentTarget: string;
  readonly thresholdsMs: Readonly<
    Record<typeof THRESHOLD_KEYS[number], number>
  >;
  readonly owners: Readonly<
    Record<OwnerKey, {
      readonly actorId: string;
      readonly contact: string;
    }>
  >;
}

interface UpstreamObservation {
  readonly observedAtMs: number;
  readonly channel: PublicationChannel;
  readonly generation: number;
  readonly sourceCommit: string;
  readonly runtimeCommit: string;
  readonly pinnedCommit: string;
  readonly eligibleHeadCommit: string;
  readonly lagSinceMs: number | null;
}

interface Heartbeat {
  readonly atMs: number;
  readonly channel: PublicationChannel;
  readonly stateRevision: number;
  readonly deployment: DeploymentIdentity | null;
}

interface WaitingRelease {
  readonly requestId: string;
  readonly priority: "normal" | "emergency";
  readonly channel: PublicationChannel;
  readonly generation: number;
  readonly sourceCommit: string;
  readonly enqueuedAtMs: number;
}

interface HoldIncident {
  readonly incidentId: string;
  readonly stateRevision: number;
  readonly heldAtMs: number;
  readonly proofDigest: string;
  readonly deployment: DeploymentIdentity;
}

interface Resumption {
  readonly priorHold: HoldIncident;
  readonly approvedBy: string;
  readonly approvedAtMs: number;
  readonly approvalDigest: string;
  readonly stateRevision: number;
  readonly sourceCommit: string;
  readonly releaseVerification: VerificationObservation;
}

export interface ChannelOperationsInput {
  readonly asOfMs: number;
  readonly policy: OperationsPolicy;
  readonly state: unknown;
  readonly deployment: DeploymentIdentity | null;
  readonly publicVerification: VerificationObservation | null;
  readonly upstream: UpstreamObservation | null;
  readonly heartbeat: Heartbeat | null;
  readonly queue: readonly WaitingRelease[];
  readonly lastHold: HoldIncident | null;
  readonly resume: Resumption | null;
}

interface Finding {
  readonly code: string;
  readonly severity: "attention" | "notice";
  readonly owner: string;
  readonly contact: string;
  readonly ageMs?: number;
  readonly limitMs?: number;
  readonly requestId?: string;
  readonly reason?: string;
}

function digest(value: unknown): boolean {
  return typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value);
}

function commit(value: unknown): boolean {
  return typeof value === "string" && /^[0-9a-f]{40}$/u.test(value) &&
    value !== "0".repeat(40);
}

function nonempty(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 &&
    value.trim() === value;
}

function positive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function timestamp(value: number, upper: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= upper;
}

function checkPolicy(policy: OperationsPolicy, asOfMs: number): void {
  if (!timestamp(asOfMs, Number.MAX_SAFE_INTEGER)) {
    throw new Error(
      "asOfMs must be a supplied UTC epoch timestamp in milliseconds",
    );
  }
  if (
    !nonempty(policy?.deploymentTarget) || !nonempty(policy?.publicOrigin) ||
    !URL.canParse(policy.publicOrigin) ||
    new URL(policy.publicOrigin).origin !== policy.publicOrigin ||
    !policy.publicOrigin.startsWith("https://")
  ) {
    throw new Error(
      "an exact HTTPS publication origin and deployment target are required",
    );
  }
  for (const key of THRESHOLD_KEYS) {
    if (!positive(policy.thresholdsMs?.[key])) {
      throw new Error(`missing or invalid policy threshold ${key}`);
    }
  }
  for (const key of OWNER_KEYS) {
    if (
      !nonempty(policy.owners?.[key]?.actorId) ||
      !nonempty(policy.owners?.[key]?.contact)
    ) throw new Error(`missing policy owner or contact for ${key}`);
  }
}

type State = ReturnType<typeof parsePublicationState>;

function validDeployment(
  deployment: DeploymentIdentity,
  state: State,
  policy: OperationsPolicy,
): boolean {
  return deployment.channel === state.channel &&
    positive(deployment.generation) &&
    commit(deployment.updatesCommit) && digest(deployment.endpointSetDigest) &&
    nonempty(deployment.deploymentId) &&
    deployment.publicOrigin === policy.publicOrigin &&
    deployment.deploymentTarget === policy.deploymentTarget;
}

function validProof(
  verification: VerificationObservation,
  deployment: DeploymentIdentity,
  hold: boolean,
  asOfMs: number,
): boolean {
  const report = verification.report;
  return timestamp(verification.verifiedAtMs, asOfMs) &&
    report?.schemaVersion === 1 && report.hold === hold &&
    report.channel === deployment.channel &&
    report.generation === deployment.generation &&
    report.updatesCommit === deployment.updatesCommit &&
    report.deploymentId === deployment.deploymentId &&
    report.deploymentTarget === deployment.deploymentTarget &&
    report.publicOrigin === deployment.publicOrigin &&
    report.endpointSetDigest === deployment.endpointSetDigest &&
    verification.proofDigest ===
      `sha256:${
        createHash("sha256").update(canonicalJson(report)).digest("hex")
      }`;
}

function validUpstream(
  upstream: UpstreamObservation,
  state: State,
  input: ChannelOperationsInput,
): boolean {
  const pin = state.published?.steps.find(({ stage }) =>
    stage === "pin-merged"
  );
  return upstream.channel === state.channel &&
    upstream.generation === state.published?.identity.generation &&
    upstream.sourceCommit === state.published.identity.sourceCommit &&
    pin?.stage === "pin-merged" &&
    upstream.runtimeCommit === pin.runtimeCommit &&
    timestamp(upstream.observedAtMs, input.asOfMs) &&
    input.asOfMs - upstream.observedAtMs <=
      input.policy.thresholdsMs.upstreamObservation &&
    commit(upstream.pinnedCommit) && commit(upstream.eligibleHeadCommit) &&
    (upstream.pinnedCommit === upstream.eligibleHeadCommit
      ? upstream.lagSinceMs === null
      : upstream.lagSinceMs !== null &&
        timestamp(upstream.lagSinceMs, upstream.observedAtMs));
}

function validResumption(
  input: ChannelOperationsInput,
  state: State,
): boolean {
  const { lastHold, resume, asOfMs, policy } = input;
  const published = state.published;
  const confirmed = published?.steps.at(-1);
  if (
    !lastHold || !resume || !published ||
    confirmed?.stage !== "publicly-verified"
  ) {
    return false;
  }
  const verification = resume.releaseVerification;
  const deployment: DeploymentIdentity = {
    channel: state.channel,
    generation: published.identity.generation,
    updatesCommit: confirmed.updatesCommit,
    deploymentId: confirmed.deploymentId,
    endpointSetDigest: confirmed.endpointSetDigest,
    publicOrigin: policy.publicOrigin,
    deploymentTarget: policy.deploymentTarget,
  };
  return nonempty(lastHold.incidentId) && digest(lastHold.proofDigest) &&
    positive(lastHold.stateRevision) && positive(resume.stateRevision) &&
    resume.stateRevision > lastHold.stateRevision &&
    resume.stateRevision <= state.revision &&
    validDeployment(lastHold.deployment, state, policy) &&
    deployment.generation > lastHold.deployment.generation &&
    deployment.updatesCommit !== lastHold.deployment.updatesCommit &&
    deployment.deploymentId !== lastHold.deployment.deploymentId &&
    canonicalJson(resume.priorHold) === canonicalJson(lastHold) &&
    resume.approvedBy === policy.owners.resume.actorId &&
    digest(resume.approvalDigest) &&
    resume.sourceCommit === published.identity.sourceCommit &&
    timestamp(lastHold.heldAtMs, asOfMs) &&
    timestamp(resume.approvedAtMs, asOfMs) &&
    lastHold.heldAtMs <= resume.approvedAtMs &&
    resume.approvedAtMs <= verification.verifiedAtMs &&
    validProof(verification, deployment, false, asOfMs) &&
    verification.proofDigest === confirmed.proofDigest;
}

/** Evaluate already collected, authenticated observations without taking any action. */
export function evaluateChannelOperations(input: ChannelOperationsInput) {
  const {
    asOfMs,
    policy,
    deployment,
    publicVerification,
    upstream,
    heartbeat,
  } = input;
  checkPolicy(policy, asOfMs);
  const state = parsePublicationState(input.state);
  if (
    !Array.isArray(input.queue) || !Object.hasOwn(input, "lastHold") ||
    !Object.hasOwn(input, "resume")
  ) {
    throw new Error(
      "queue and hold history observations must be supplied explicitly",
    );
  }
  const { thresholdsMs, owners } = policy;
  const findings: Finding[] = [];
  function record(
    code: string,
    role: OwnerKey,
    details: Omit<Partial<Finding>, "code" | "contact" | "owner"> = {},
  ) {
    const { actorId: owner, contact } = owners[role];
    findings.push({ code, severity: "attention", owner, contact, ...details });
  }

  let upstreamLagMs = null;
  if (!upstream || !validUpstream(upstream, state, input)) {
    record("upstream-evidence-invalid", "upstream");
  } else {
    upstreamLagMs = upstream.lagSinceMs === null
      ? 0
      : asOfMs - upstream.lagSinceMs;
    if (upstreamLagMs > thresholdsMs.upstreamLag) {
      record("upstream-lag", "upstream", {
        ageMs: upstreamLagMs,
        limitMs: thresholdsMs.upstreamLag,
      });
    }
  }

  let heartbeatAgeMs = null;
  if (!heartbeat) {
    record("heartbeat-missing", "heartbeat");
  } else if (
    !timestamp(heartbeat.atMs, asOfMs) || heartbeat.channel !== state.channel ||
    heartbeat.stateRevision !== state.revision ||
    canonicalJson(heartbeat.deployment) !== canonicalJson(deployment)
  ) {
    record("heartbeat-invalid", "heartbeat");
  } else {
    heartbeatAgeMs = asOfMs - heartbeat.atMs;
    if (heartbeatAgeMs > thresholdsMs.heartbeat) {
      record("heartbeat-stale", "heartbeat", {
        ageMs: heartbeatAgeMs,
        limitMs: thresholdsMs.heartbeat,
      });
    }
  }

  const seenRequests = new Set<string>();
  for (const item of input.queue) {
    const role = item.priority === "emergency"
      ? "emergencyQueue"
      : "normalQueue";
    if (
      item.channel !== state.channel || !positive(item.generation) ||
      item.generation <= (state.published?.identity.generation ?? 0) ||
      !nonempty(item.requestId) || seenRequests.has(item.requestId) ||
      !["normal", "emergency"].includes(item.priority) ||
      !commit(item.sourceCommit) || !timestamp(item.enqueuedAtMs, asOfMs)
    ) {
      record("queue-evidence-invalid", role, { requestId: item.requestId });
      continue;
    }
    seenRequests.add(item.requestId);
    const ageMs = asOfMs - item.enqueuedAtMs;
    const limitMs = thresholdsMs[role];
    if (ageMs > limitMs) {
      record("queue-wait-exceeded", role, {
        requestId: item.requestId,
        ageMs,
        limitMs,
      });
    }
  }

  const hold = state.hold !== null;
  const confirmed = state.published?.steps.at(-1);
  const validPublic = deployment && publicVerification &&
    validDeployment(deployment, state, policy) &&
    (!state.published ||
      deployment.generation === state.published.identity.generation) &&
    (hold || (confirmed?.stage === "publicly-verified" &&
      deployment.endpointSetDigest === confirmed.endpointSetDigest)) &&
    asOfMs - publicVerification.verifiedAtMs <=
      thresholdsMs.publicVerification &&
    validProof(publicVerification, deployment, hold, asOfMs);
  if (!validPublic) record("public-verification-invalid", "publication");

  let resumeStatus: "held" | "not-observed" | "verified" | "unverified" =
    "not-observed";
  if (state.hold) {
    resumeStatus = "held";
    record("hold-active", "hold", {
      severity: "notice",
      reason: state.hold.reason,
    });
  } else if (input.lastHold !== null || input.resume !== null) {
    resumeStatus = validPublic && validResumption(input, state)
      ? "verified"
      : "unverified";
    if (resumeStatus === "unverified") record("resume-unverified", "resume");
  }

  return {
    schemaVersion: 1,
    channel: state.channel,
    stateRevision: state.revision,
    asOfMs,
    deployment,
    status: findings.some(({ severity }) => severity === "attention")
      ? "attention"
      : hold
      ? "held"
      : "healthy",
    resumeStatus,
    upstreamLagMs,
    heartbeatAgeMs,
    findings,
  };
}

if (import.meta.main) {
  try {
    if (Deno.args.length !== 1) {
      throw new Error("usage: check-channel-operations.ts <observation.json>");
    }
    const input: ChannelOperationsInput = JSON.parse(
      await Deno.readTextFile(Deno.args[0]),
    );
    const result = evaluateChannelOperations(input);
    console.log(JSON.stringify(result));
    if (result.status === "attention") Deno.exitCode = 2;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exitCode = 1;
  }
}

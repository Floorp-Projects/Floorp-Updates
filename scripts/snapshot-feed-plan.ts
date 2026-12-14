import { createHash } from "node:crypto";
import {
  type CandidateIdentity,
  type ChannelPublicationState,
  parsePublicationState,
} from "./channel-publication-state.ts";
import {
  canonicalJson,
  compareFirefoxVersion,
  TARGET_DEFINITIONS,
  type TargetKey,
} from "./stable-update-v2.ts";

interface FileIdentity {
  readonly name: string;
  readonly size: number;
  readonly digest: string;
}

interface ReleaseIdentity {
  readonly repository: string;
  readonly id: number;
  readonly tag: string;
  readonly sourceCommit: string;
}

type TargetSet<T> = Readonly<Partial<Record<TargetKey, T>>>;
type SnapshotFlavor = "daylight" | "starlight";

interface SnapshotHandoff {
  readonly expectedBaseCommit: string;
  readonly approvedTargets: readonly TargetKey[];
  readonly runtimeTrain: string;
  readonly release: ReleaseIdentity & {
    readonly assetIds: TargetSet<number>;
  };
  readonly signing: {
    readonly approval_sha256: string;
    readonly receipt_sha256: string;
    readonly candidate_metadata_sha256: string;
    readonly marChannelId: string;
    readonly targets: TargetSet<{ readonly mar: FileIdentity }>;
  };
}

interface ObservedTarget {
  readonly artifact: unknown;
  readonly releaseAsset: FileIdentity & {
    readonly id: number;
    readonly url: string;
  };
  readonly marBody: Iterable<Uint8Array>;
}

interface SnapshotOffer {
  readonly schemaVersion: 1;
  readonly identity: CandidateIdentity;
  readonly machineVersion: string;
  readonly geckoVersion: string;
  readonly snapshotSequence: string;
  readonly releaseId: number;
  readonly manifestDigest: string;
  readonly endpointSha256: Readonly<Record<string, string>>;
}

export interface SnapshotPlanInput {
  readonly handoff: SnapshotHandoff;
  readonly candidateMetadata: Uint8Array;
  readonly release: ReleaseIdentity & { readonly immutable: boolean };
  readonly targets: TargetSet<ObservedTarget>;
  readonly snapshot: {
    readonly checkoutCommit: string;
    readonly observedMainCommit: string;
    readonly publication: ChannelPublicationState;
    readonly prior: SnapshotOffer | null;
    readonly files: Readonly<Record<string, Uint8Array>>;
  };
}

const MACHINE =
  /^((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))-(daylight|starlight)\.([1-9][0-9]*)$/u;
const GECKO =
  /^((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))?)(?:b([1-9][0-9]*))?$/u;
const SHA256 = /^sha256:[0-9a-f]{64}$/u;
const SHA512 = /^[0-9a-f]{128}$/u;
const GIT_COMMIT = /^(?!0{40}$)[0-9a-f]{40}$/u;
const UUID_V7 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const TARGET_KEYS = TARGET_DEFINITIONS.map(({ key }) => key);
const PRODUCT = { daylight: "Daylight", starlight: "Starlight" } as const;
const RUNTIME_TRACKING_REFS = {
  release: "nora-0.2.0",
  beta: "nora-beta",
} as const;
const PUBLIC_UPDATE_TAG =
  /^ {2}<update type="minor" displayVersion="[^"]+" appVersion="([^"]+)" platformVersion="([^"]+)" buildID="[^"]+" appVersion2="([^"]+)" buildID2="[^"]+">$/u;

function sha256(value: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function canonicalDigest(value: unknown): string {
  return sha256(canonicalJson(value));
}

function same(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function fields(
  value: unknown,
  keys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  if (
    Object.keys(value).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new Error(`${label} contains unknown or missing fields`);
  }
  return value as Record<string, unknown>;
}

function match(
  value: unknown,
  pattern: RegExp,
  label: string,
): RegExpExecArray {
  const matched = typeof value === "string" ? pattern.exec(value) : null;
  if (!matched || matched[0] !== value) {
    throw new Error(`${label} has an invalid format`);
  }
  return matched;
}

function positive(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return value;
}

function validateDay(value: unknown, label: string): string {
  const day = match(value, /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u, label)[0];
  const date = new Date(day);
  if (
    !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day
  ) {
    throw new Error(`${label} must be a real UTC calendar date`);
  }
  return day;
}

function buildId(value: unknown): string {
  const id = match(value, /^[0-9]{14}$/u, "buildID")[0];
  const day = validateDay(
    `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)}`,
    "buildID",
  );
  const date = new Date(
    `${day}T${id.slice(8, 10)}:${id.slice(10, 12)}:${id.slice(12)}Z`,
  );
  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 19).replace(/\D/gu, "") !== id
  ) throw new Error("buildID must be a real UTC timestamp");
  return id;
}

function readGeckoVersion(value: unknown) {
  const [version, numeric, rawBeta] = match(value, GECKO, "Gecko version");
  const parts = numeric.split(".").map(Number);
  if (parts.some((part) => part > 65535)) {
    throw new Error("Windows version exceeds a 16-bit component");
  }
  const beta = rawBeta === undefined ? undefined : Number(rawBeta);
  if (beta !== undefined && beta > 2147483647) {
    throw new Error("Gecko beta sequence exceeds the native comparison range");
  }
  return { version, parts, beta };
}

function readMachine(value: unknown, flavor: SnapshotFlavor, label: string) {
  const [machineVersion, base, observedFlavor, sequence] = match(
    value,
    MACHINE,
    label,
  );
  if (observedFlavor !== flavor) {
    throw new Error(`${label} has the wrong flavor`);
  }
  if (flavor === "starlight" && base !== "0.1.0") {
    throw new Error("Starlight epoch must be 0.1.0");
  }
  return { machineVersion, base, sequence };
}

function readVersions(value: unknown, flavor: SnapshotFlavor) {
  const product = PRODUCT[flavor];
  const versions = fields(value, [
    "schemaVersion",
    "flavor",
    "machineVersion",
    "geckoVersion",
    "displayVersion",
    "buildDate",
    "snapshotSequence",
    "revision",
    "windowsProductVersion",
  ], `${product} versions`);
  if (versions.schemaVersion !== 1 || versions.flavor !== flavor) {
    throw new Error(
      `${product} versions require schemaVersion 1 and ${product} flavor`,
    );
  }
  const { machineVersion, base, sequence } = readMachine(
    versions.machineVersion,
    flavor,
    `${product} machineVersion`,
  );
  if (versions.snapshotSequence !== sequence) {
    throw new Error("snapshotSequence differs from machineVersion");
  }
  const { version: geckoVersion } = readGeckoVersion(versions.geckoVersion);
  const windows = [...base.split(".").map(Number), Number(sequence)];
  if (windows.some((number) => number > 65535)) {
    throw new Error("Windows version exceeds a 16-bit component");
  }
  if (!same(versions.windowsProductVersion, windows)) {
    throw new Error("windowsProductVersion differs from the machine version");
  }
  const day = validateDay(versions.buildDate, "buildDate");
  const revision = positive(versions.revision, "revision");
  const displayVersion = `Floorp ${product} Snapshot ${day}${
    revision === 1 ? "" : ` (revision ${revision})`
  }`;
  if (versions.displayVersion !== displayVersion) {
    throw new Error(`unexpected ${product} displayVersion`);
  }
  return { machineVersion, base, sequence, geckoVersion, displayVersion };
}

function compareGecko(left: string, right: string): number {
  const a = readGeckoVersion(left);
  const b = readGeckoVersion(right);
  for (
    let index = 0;
    index < Math.max(a.parts.length, b.parts.length);
    index++
  ) {
    const numeric = (a.parts[index] ?? 0) - (b.parts[index] ?? 0);
    if (numeric !== 0) return numeric;
    const betaA = index === a.parts.length - 1 ? a.beta : undefined;
    const betaB = index === b.parts.length - 1 ? b.beta : undefined;
    if (betaA === betaB) continue;
    if (betaA === undefined) return 1;
    if (betaB === undefined) return -1;
    return betaA - betaB;
  }
  return 0;
}

function checkTargetSet(
  keys: readonly TargetKey[],
  value: object,
  label: string,
): void {
  const received = Object.keys(value).sort();
  if (!same(received, [...keys].sort())) {
    throw new Error(`${label} target inventory differs from approval`);
  }
}

function readBuildIdentity(record: Record<string, unknown>) {
  return {
    buildID: buildId(record.buildID),
    buildID2: match(record.buildID2, UUID_V7, "buildID2")[0],
  };
}

type RuntimeManifestProof = {
  readonly bytes: Uint8Array;
  readonly digest: string;
};

function readStarlightRuntime(
  proof: RuntimeManifestProof,
  signedPin: Record<string, unknown>,
  approvedTargets: readonly TargetKey[],
): string {
  match(proof.digest, SHA256, "approved Runtime manifest digest");
  if (
    proof.digest !== signedPin.manifestSha256 ||
    sha256(proof.bytes) !== proof.digest
  ) {
    throw new Error(
      "Runtime manifest digest differs from approval or the signed candidate",
    );
  }
  const manifest = fields(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(proof.bytes)),
    [
      "schema_version",
      "train",
      "flavor",
      "tracking_ref",
      "update_channel",
      "runtime",
      "targets",
    ],
    "Starlight Runtime manifest",
  );
  const train = manifest.train;
  if (
    manifest.schema_version !== 1 || manifest.flavor !== "starlight" ||
    manifest.update_channel !== "starlight" ||
    (train !== "release" && train !== "beta") ||
    manifest.tracking_ref !== RUNTIME_TRACKING_REFS[train] ||
    manifest.tracking_ref !== signedPin.train
  ) {
    throw new Error(
      "Starlight Runtime manifest differs from the approved flavor or train",
    );
  }

  const runtime = fields(manifest.runtime, [
    "repository",
    "workflow_path",
    "head_sha",
    "workflow_run_id",
    "run_attempt",
    "expected_build_id",
    "manifest_artifact",
  ], "Starlight Runtime source");
  if (
    runtime.repository !== "Floorp-Projects/Floorp-Runtime" ||
    runtime.workflow_path !== ".github/workflows/daily-build.yml" ||
    runtime.head_sha !== signedPin.commit
  ) {
    throw new Error(
      "Starlight Runtime source differs from the approved workflow or commit",
    );
  }
  positive(runtime.workflow_run_id, "Runtime workflow run ID");
  positive(runtime.run_attempt, "Runtime run attempt");
  const expectedBuild = buildId(runtime.expected_build_id);
  const sourceManifest = fields(runtime.manifest_artifact, [
    "id",
    "name",
    "digest",
  ], "Runtime source manifest artifact");
  if (sourceManifest.name !== "floorp-runtime-build-manifest-v2") {
    throw new Error("unexpected Runtime source manifest artifact name");
  }
  const artifactIds = new Set([
    positive(sourceManifest.id, "Runtime source manifest artifact ID"),
  ]);
  const artifactDigests = new Set([
    match(
      sourceManifest.digest,
      SHA256,
      "Runtime source manifest artifact digest",
    )[0],
  ]);
  if (
    !Array.isArray(manifest.targets) || !manifest.targets.length ||
    manifest.targets.length > TARGET_DEFINITIONS.length
  ) {
    throw new Error("invalid Starlight Runtime target inventory");
  }
  const found = new Set<TargetKey>();
  for (const row of manifest.targets) {
    const target = fields(row, [
      "platform",
      "arch",
      "artifact_id",
      "artifact_digest",
      "observed_build_id",
      "observed_update_channel",
    ], "native Runtime target");
    const definition = TARGET_DEFINITIONS.find(({ platform, metadataArch }) =>
      (platform === "WINNT" ? "Windows" : platform) === target.platform &&
      metadataArch === target.arch
    );
    if (!definition || found.has(definition.key)) {
      throw new Error("unknown or duplicate Runtime target");
    }
    const id = positive(target.artifact_id, "native Runtime artifact ID");
    const digest = match(
      target.artifact_digest,
      SHA256,
      "native Runtime artifact digest",
    )[0];
    if (artifactIds.has(id) || artifactDigests.has(digest)) {
      throw new Error("duplicate Runtime artifact identity");
    }
    if (
      target.observed_build_id !== expectedBuild ||
      target.observed_update_channel !== "starlight"
    ) {
      throw new Error(
        "Runtime target BuildID or channel differs from the Starlight manifest",
      );
    }
    found.add(definition.key);
    artifactIds.add(id);
    artifactDigests.add(digest);
  }
  if (approvedTargets.some((key) => !found.has(key))) {
    throw new Error(
      "Starlight Runtime target inventory is missing an approved target",
    );
  }
  return expectedBuild;
}

function readCandidate(
  input: SnapshotPlanInput,
  state: ChannelPublicationState,
  flavor: SnapshotFlavor,
  runtimeProof: RuntimeManifestProof | undefined,
) {
  const product = PRODUCT[flavor];
  const { handoff, candidateMetadata } = input;
  const { signing } = handoff;
  if (sha256(candidateMetadata) !== signing.candidate_metadata_sha256) {
    throw new Error(
      "candidate metadata digest differs from the approved signing handoff",
    );
  }
  const metadata = fields(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(candidateMetadata),
    ),
    ["schemaVersion", "identity", "runtime", "versions", "builds"],
    "candidate metadata",
  );
  if (metadata.schemaVersion !== 1) {
    throw new Error("unsupported candidate metadata schemaVersion");
  }
  const authoritative = state.active ?? state.published;
  if (!authoritative || !same(metadata.identity, authoritative.identity)) {
    throw new Error(
      `candidate identity differs from the ${product} release ledger`,
    );
  }
  const runtime = fields(
    metadata.runtime,
    flavor === "starlight"
      ? ["flavor", "train", "commit", "manifestSha256"]
      : ["flavor", "train", "commit"],
    "Runtime pin",
  );
  match(handoff.runtimeTrain, /^[A-Za-z0-9._-]+$/u, "approved Runtime train");
  const pin = authoritative.steps.find(({ stage }) => stage === "pin-merged");
  if (
    runtime.flavor !== flavor || runtime.train !== handoff.runtimeTrain ||
    (flavor === "daylight" && runtime.train !== RUNTIME_TRACKING_REFS.beta) ||
    pin?.stage !== "pin-merged" || runtime.commit !== pin.runtimeCommit
  ) {
    throw new Error(
      `Runtime pin differs from the approved ${product} train, flavor or commit`,
    );
  }
  const signed = authoritative.steps.find(({ stage }) => stage === "signed");
  if (
    signed?.stage !== "signed" || signed.proofDigest !== signing.receipt_sha256
  ) {
    throw new Error(
      `signing receipt differs from the ${product} release ledger`,
    );
  }
  match(signing.approval_sha256, SHA256, "signing approval digest");
  if (signing.marChannelId !== `floorp-${flavor}`) {
    throw new Error(`signed MAR has the wrong ${product} channel ID`);
  }
  const released = authoritative.steps.find(({ stage }) =>
    stage === "released"
  );
  if (
    released?.stage !== "released" ||
    released.releaseId !== String(handoff.release.id)
  ) {
    throw new Error(`release ID differs from the ${product} release ledger`);
  }
  if (
    authoritative === state.active &&
    authoritative.steps.at(-1)?.stage !== "released"
  ) {
    throw new Error(
      "active candidate must reach the released stage before planning XML",
    );
  }
  if (flavor === "starlight" && !runtimeProof) {
    throw new Error("Starlight requires an approved Runtime manifest");
  }
  const builds = fields(
    metadata.builds,
    handoff.approvedTargets,
    "approved builds",
  );
  return {
    identity: authoritative.identity,
    versions: readVersions(metadata.versions, flavor),
    builds: Object.fromEntries(
      Object.entries(builds).map(([key, identity]) => [
        key,
        readBuildIdentity(
          fields(identity, ["buildID", "buildID2"], `${key} approved build`),
        ),
      ]),
    ),
    runtimeBuildId: runtimeProof
      ? readStarlightRuntime(runtimeProof, runtime, handoff.approvedTargets)
      : undefined,
  };
}

function readArtifact(value: unknown) {
  const artifact = fields(value, [
    "schemaVersion",
    "buildID",
    "buildID2",
    "mar",
  ], "snapshot artifact");
  if (artifact.schemaVersion !== 1) {
    throw new Error("unsupported snapshot artifact schemaVersion");
  }
  const mar = fields(
    artifact.mar,
    ["url", "size", "sha512"],
    "snapshot artifact mar",
  );
  return {
    ...readBuildIdentity(artifact),
    size: positive(mar.size, "MAR size"),
    url: mar.url,
    sha512: match(mar.sha512, SHA512, "MAR SHA-512")[0],
  };
}

function verifyMar(
  key: TargetKey,
  target: ObservedTarget,
  handoff: SnapshotHandoff,
  versions: ReturnType<typeof readVersions>,
  flavor: SnapshotFlavor,
  runtimeBuildId: string | undefined,
  build: ReturnType<typeof readBuildIdentity>,
) {
  const { releaseAsset } = target;
  if (
    positive(releaseAsset.id, "release asset ID") !==
      handoff.release.assetIds[key]
  ) {
    throw new Error(`${key} release asset ID differs from the approved ID`);
  }
  const signed = handoff.signing.targets[key]!.mar;
  const name = match(
    signed.name,
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.mar$/u,
    "signed MAR name",
  )[0];
  // Receipt and asset can agree with each other even if they refer to a
  // different channel or architecture. Derive the name from the target.
  const expectedName = TARGET_DEFINITIONS.find((target) => target.key === key)!
    .assetName.replace(/^floorp-/u, `floorp-${flavor}-`);
  if (name !== expectedName) {
    throw new Error(`${key} signed MAR name must be ${expectedName}`);
  }
  const size = positive(signed.size, "signed MAR size");
  match(signed.digest, SHA256, "signed MAR digest");
  if (
    releaseAsset.name !== name || releaseAsset.size !== size ||
    releaseAsset.digest !== signed.digest
  ) {
    throw new Error(`${key} release asset differs from the signed MAR`);
  }
  const artifact = readArtifact(target.artifact);
  if (runtimeBuildId !== undefined && artifact.buildID !== runtimeBuildId) {
    throw new Error(
      `${key} snapshot artifact differs from the approved Runtime BuildID`,
    );
  }
  if (
    artifact.buildID !== build.buildID || artifact.buildID2 !== build.buildID2
  ) {
    throw new Error(
      `${key} snapshot artifact differs from the approved build identity`,
    );
  }
  const url =
    `https://github.com/${handoff.release.repository}/releases/download/${handoff.release.tag}/${name}`;
  if (
    releaseAsset.url !== url || artifact.url !== url || artifact.size !== size
  ) {
    throw new Error(
      `${key} snapshot artifact URL or MAR size differs from the release asset`,
    );
  }
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  let bytes = 0;
  for (const chunk of target.marBody) {
    if (!(chunk instanceof Uint8Array)) {
      throw new Error(`${key} MAR body must contain bytes`);
    }
    bytes += chunk.byteLength;
    if (bytes > size) {
      throw new Error(`${key} MAR size exceeds the release asset`);
    }
    sha256.update(chunk);
    sha512.update(chunk);
  }
  if (bytes !== size) {
    throw new Error(`${key} MAR size differs from the release asset`);
  }
  if (`sha256:${sha256.digest("hex")}` !== signed.digest) {
    throw new Error(`${key} MAR SHA-256 differs from signing receipt`);
  }
  if (sha512.digest("hex") !== artifact.sha512) {
    throw new Error(`${key} MAR SHA-512 differs from snapshot metadata`);
  }

  // These values are validated canonical ASCII above. Match #3284's attribute
  // order and line endings so the planned bytes have the same XML contract.
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<updates>",
    `  <update type="minor" displayVersion="${versions.displayVersion}" appVersion="${versions.geckoVersion}" platformVersion="${versions.geckoVersion}" buildID="${artifact.buildID}" appVersion2="${versions.machineVersion}" buildID2="${artifact.buildID2}">`,
    `    <patch type="complete" URL="${url}" size="${size}" hashFunction="sha512" hashValue="${artifact.sha512}"/>`,
    "  </update>",
    "</updates>",
    "",
  ].join("\n");
  return {
    xml,
    url,
    assetId: releaseAsset.id,
    buildID2: artifact.buildID2,
    approved: { channel: flavor, size, sha256: signed.digest },
  };
}

function checkPrior(
  input: SnapshotPlanInput,
  current: ChannelPublicationState,
  endpointPaths: string[],
  flavor: SnapshotFlavor,
): void {
  const product = PRODUCT[flavor];
  const { prior, files } = input.snapshot;
  for (const path of Object.keys(files)) {
    const lower = path.toLowerCase();
    if (
      lower.startsWith(`browser/${flavor}/`) && lower.endsWith("/update.xml") &&
      !endpointPaths.includes(path)
    ) {
      throw new Error(
        `unplanned ${product} endpoint already exists at ${path}`,
      );
    }
  }
  if (prior === null) {
    if (current.published) {
      throw new Error(`the published ${product} offer state is missing`);
    }
    return;
  }
  const published = current.published;
  const receipt = published?.steps.at(-1);
  if (
    prior.schemaVersion !== 1 || !published ||
    !same(published.identity, prior.identity) ||
    receipt?.stage !== "publicly-verified" ||
    receipt.endpointSetDigest !== canonicalDigest(prior.endpointSha256)
  ) {
    throw new Error(
      `prior ${product} offer differs from the published release ledger`,
    );
  }
  const release = published.steps.find(({ stage }) => stage === "released");
  if (
    release?.stage !== "released" ||
    release.releaseId !== String(prior.releaseId)
  ) {
    throw new Error(
      "prior release ID differs from the published release ledger",
    );
  }
  const { sequence } = readMachine(
    prior.machineVersion,
    flavor,
    "prior machineVersion",
  );
  if (prior.snapshotSequence !== sequence) {
    throw new Error("prior snapshotSequence differs from machineVersion");
  }
  match(prior.manifestDigest, SHA256, "prior manifest digest");
  for (const [path, hash] of Object.entries(prior.endpointSha256)) {
    if (
      !endpointPaths.includes(path) || !files[path] ||
      sha256(files[path]) !== hash
    ) {
      throw new Error(`published XML drift or missing target at ${path}`);
    }
    const updateTag =
      new TextDecoder("utf-8", { fatal: true }).decode(files[path])
        .split(/\r?\n/u, 3)[2];
    const versions = PUBLIC_UPDATE_TAG.exec(updateTag);
    if (
      versions?.[1] !== prior.geckoVersion ||
      versions[2] !== prior.geckoVersion ||
      versions[3] !== prior.machineVersion
    ) {
      throw new Error(
        `published XML versions differ from prior state at ${path}`,
      );
    }
  }
}

function checkForwardVersions(
  versions: ReturnType<typeof readVersions>,
  prior: SnapshotOffer,
  releaseId: number,
  flavor: SnapshotFlavor,
): void {
  if (versions.machineVersion === prior.machineVersion) return;
  const { base: oldBase } = readMachine(
    prior.machineVersion,
    flavor,
    "prior machineVersion",
  );
  const baseOrder = compareFirefoxVersion(versions.base, oldBase);
  if (baseOrder < 0) {
    throw new Error(`${PRODUCT[flavor]} base downgrade`);
  }
  if (
    baseOrder === 0 &&
    BigInt(versions.sequence) < BigInt(prior.snapshotSequence)
  ) {
    throw new Error("older snapshot sequence");
  }
  if (compareGecko(versions.geckoVersion, prior.geckoVersion) < 0) {
    throw new Error(`${PRODUCT[flavor]} Gecko downgrade`);
  }
  if (releaseId === prior.releaseId) {
    throw new Error("new snapshot requires a distinct immutable release ID");
  }
}

/** Calculate an exact-path update plan from trusted local observations. */
export function planSnapshotFeed(
  input: SnapshotPlanInput,
  flavor: SnapshotFlavor,
  runtimeProof?: RuntimeManifestProof,
) {
  const product = PRODUCT[flavor];
  const { handoff, release, snapshot } = input;
  match(handoff.expectedBaseCommit, GIT_COMMIT, "expected base commit");
  if (
    snapshot.checkoutCommit !== handoff.expectedBaseCommit ||
    snapshot.observedMainCommit !== handoff.expectedBaseCommit
  ) {
    throw new Error(
      "checked out and observed base commit must match the approved base",
    );
  }
  const state = parsePublicationState(snapshot.publication);
  if (state.channel !== flavor) {
    throw new Error(`expected a ${product} release ledger`);
  }
  if (state.hold !== null) throw new Error(`${product} is on hold`);
  const keys = handoff.approvedTargets;
  if (
    !keys.length || new Set(keys).size !== keys.length ||
    keys.some((key) => !TARGET_KEYS.includes(key))
  ) throw new Error(`invalid ${product} target inventory`);
  const { identity, versions, builds, runtimeBuildId } = readCandidate(
    input,
    state,
    flavor,
    runtimeProof,
  );
  const expectedRelease = handoff.release;
  positive(expectedRelease.id, "release ID");
  if (release.immutable !== true) {
    throw new Error("observed release must be immutable");
  }
  if (
    expectedRelease.repository !== "Floorp-Projects/Floorp" ||
    release.repository !== expectedRelease.repository ||
    release.id !== expectedRelease.id || release.tag !== expectedRelease.tag ||
    release.sourceCommit !== identity.sourceCommit ||
    release.sourceCommit !== expectedRelease.sourceCommit
  ) {
    throw new Error(
      "observed release identity differs from the approved release",
    );
  }
  match(
    expectedRelease.tag,
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/u,
    "pinned release tag",
  );

  checkTargetSet(keys, input.targets, "observed release");
  checkTargetSet(keys, expectedRelease.assetIds, "approved release");
  checkTargetSet(keys, handoff.signing.targets, "signing receipt");
  const definitions = TARGET_DEFINITIONS.filter(({ key }) =>
    keys.includes(key)
  );
  const endpoint = (platform: string, arch: string) =>
    `browser/${flavor}/${platform}/${arch}/update.xml`;
  const paths = definitions.flatMap(({ endpoints }) =>
    endpoints.map(([platform, arch]) => endpoint(platform, arch))
  );
  checkPrior(input, state, paths, flavor);
  const prior = snapshot.prior;
  if (prior) checkForwardVersions(versions, prior, release.id, flavor);

  const verified = definitions.map((definition) => ({
    definition,
    ...verifyMar(
      definition.key,
      input.targets[definition.key]!,
      handoff,
      versions,
      flavor,
      runtimeBuildId,
      builds[definition.key],
    ),
  }));
  if (
    new Set(verified.map(({ assetId }) => assetId)).size !== verified.length ||
    new Set(verified.map(({ url }) => url)).size !== verified.length
  ) {
    throw new Error("each target requires a distinct release asset ID and URL");
  }
  if (
    flavor === "starlight" &&
    new Set(verified.map(({ buildID2 }) => buildID2)).size !== 1
  ) {
    throw new Error("Starlight snapshot artifacts must have the same BuildID2");
  }
  const desired = verified.flatMap(({ definition, xml }) =>
    definition.endpoints.map(([platform, arch]) => ({
      path: endpoint(platform, arch),
      xml,
    }))
  );
  const endpointSha256 = Object.fromEntries(
    desired.map(({ path, xml }) => [path, sha256(xml)]),
  );
  const endpointSetDigest = canonicalDigest(endpointSha256);
  const approvedMars = Object.fromEntries(
    verified.map(({ url, approved }) => [url, approved]),
  );
  const next: SnapshotOffer = {
    schemaVersion: 1,
    identity,
    machineVersion: versions.machineVersion,
    geckoVersion: versions.geckoVersion,
    snapshotSequence: versions.sequence,
    releaseId: release.id,
    manifestDigest: canonicalDigest({
      signing: handoff.signing,
      release: handoff.release,
      approvedMars,
      endpointSha256,
    }),
    endpointSha256,
  };

  const plan = {
    baseCommit: handoff.expectedBaseCommit,
    expectedStateRevision: state.revision,
    next,
    endpointSha256,
    endpointSetDigest,
    approvedMars,
  };
  if (prior?.machineVersion === versions.machineVersion) {
    if (!same(next, prior)) {
      throw new Error("same machine version has different input");
    }
    return { ...plan, writes: [] };
  }
  const writes = desired.filter(({ path }) =>
    !snapshot.files[path] ||
    sha256(snapshot.files[path]) !== endpointSha256[path]
  );
  if (!writes.length) {
    throw new Error("new snapshot has no XML difference to publish");
  }
  return { ...plan, writes };
}

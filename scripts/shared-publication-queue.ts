import { createHash } from "node:crypto";
import {
  advancePublication,
  type CandidateIdentity,
  type ChannelPublicationState,
  parsePublicationState,
  placePublicationHold,
  type PublicationChannel,
  type PublicationEvidence,
} from "./channel-publication-state.ts";
import {
  isSnapshotNotificationChannel,
  notificationFeedPath,
  type SnapshotNotificationChannel,
  validateNotificationPayload,
} from "./notifications-common.ts";
import { canonicalJson, TARGET_DEFINITIONS } from "./stable-update-v2.ts";

// These refs belong to the offline prototype, outside both branch and remote namespaces.
const STATE_REF = "refs/floorp-simulation/queue";
const MAIN_REF = "refs/floorp-simulation/main";
const CHANNELS = ["stable", "daylight", "starlight"] as const;
const TARGETS = TARGET_DEFINITIONS.flatMap(({ endpoints }) => [...endpoints]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sha256Pattern = /^sha256:[0-9a-f]{64}$/u;
const objectIdPattern = /^[0-9a-f]{40}$/u;
const pathToken = /^[a-zA-Z0-9._/-]+$/u;

interface RequestIntent {
  readonly id: string;
  readonly changesDigest: string;
}

type SharedRequest =
  & RequestIntent
  & (
    | Readonly<{ producer: "release"; identity: CandidateIdentity }>
    | Readonly<{
      producer: "hold";
      channel: PublicationChannel;
      reason: string;
      proofDigest: string;
    }>
    | Readonly<{
      producer: "notifications";
      channel?: SnapshotNotificationChannel;
    }>
    | Readonly<{ producer: "flasco" | "legacy" | "site" }>
  );

interface DeploymentReceipt {
  readonly updatesCommit: string;
  readonly deploymentTarget: string;
  readonly deploymentId: string;
  readonly result: "complete" | "partial" | "failed";
  readonly proofDigest: string;
}

interface ChannelProof {
  readonly proofDigest: string;
  readonly report: {
    readonly [key: string]: unknown;
    readonly schemaVersion: 1;
    readonly channel: string;
    readonly generation: number;
    readonly hold: boolean;
    readonly publicOrigin: string;
    readonly deploymentTarget: string;
    readonly updatesCommit: string;
    readonly deploymentId: string;
    readonly endpointSetDigest: string;
  };
}

export type SharedCommand =
  | Readonly<{ kind: "enqueue"; request: SharedRequest }>
  | Readonly<{ kind: "claim"; id: string }>
  | Readonly<{ kind: "publish-commit"; fence: number; commit: string }>
  | Readonly<{ kind: "begin-deploy"; fence: number; sequence: number }>
  | Readonly<{
    kind: "record-deploy";
    fence: number;
    sequence: number;
    receipt: DeploymentReceipt;
  }>
  | Readonly<{
    kind: "record-public-failure";
    fence: number;
    sequence: number;
    deploymentId: string;
    proofDigest: string;
  }>
  | Readonly<
    { kind: "complete"; fence: number; proofs: readonly ChannelProof[] }
  >;

interface SharedChannel {
  readonly paths: readonly string[];
  readonly publication: ChannelPublicationState;
}

interface SharedConfiguration {
  readonly publicOrigin: string;
  readonly deploymentTarget: string;
  readonly channels: Partial<Record<PublicationChannel, SharedChannel>>;
}

interface EndpointExpectation {
  readonly digest: string;
  readonly generation: number;
  readonly hold: boolean;
}

interface DeploymentAttempt {
  readonly sequence: number;
  readonly receipt: DeploymentReceipt | null;
  readonly publicFailureDigest: string | null;
}

interface ActiveTransaction {
  readonly request: SharedRequest;
  readonly fence: number;
  readonly base: string;
  readonly commit: string | null;
  readonly endpoints: Readonly<Record<string, EndpointExpectation>> | null;
  readonly attempts: readonly DeploymentAttempt[];
}

interface CompletedTransaction {
  readonly request: SharedRequest;
  readonly fence: number;
  readonly commit: string;
  readonly deploymentId: string;
  readonly verificationDigest: string;
}

interface SharedState extends SharedConfiguration {
  readonly schemaVersion: 1;
  readonly main: string;
  readonly lastFence: number;
  readonly queue: readonly SharedRequest[];
  readonly active: ActiveTransaction | null;
  readonly completed: readonly CompletedTransaction[];
}

export interface SharedSnapshot {
  readonly objectId: string;
  readonly state: SharedState;
}

function sha256(value: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function canonicalDigest(value: unknown): string {
  return sha256(canonicalJson(value));
}

function same(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function requireObjectId(value: string): void {
  if (
    typeof value !== "string" || !objectIdPattern.test(value) ||
    value === "0".repeat(40)
  ) {
    throw new Error("expected a full Git object ID");
  }
}

function requireDigest(value: string): void {
  if (typeof value !== "string" || !sha256Pattern.test(value)) {
    throw new Error("expected a SHA-256 digest");
  }
}

function requireIdentifier(value: string, name: string): void {
  if (typeof value !== "string" || !value || value.trim() !== value) {
    throw new Error(`invalid ${name}`);
  }
}

async function gitBytes(
  repo: string,
  args: string[],
  input?: string,
): Promise<Uint8Array> {
  const command = new Deno.Command("git", {
    cwd: repo,
    args: ["--no-replace-objects", ...args],
    stdin: input === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  });
  let result: Deno.CommandOutput;
  if (input === undefined) {
    result = await command.output();
  } else {
    const process = command.spawn();
    const writer = process.stdin.getWriter();
    await writer.write(encoder.encode(input));
    await writer.close();
    result = await process.output();
  }
  if (!result.success) throw new Error(decoder.decode(result.stderr).trim());
  return result.stdout;
}

async function git(
  repo: string,
  args: string[],
  input?: string,
): Promise<string> {
  return decoder.decode(await gitBytes(repo, args, input)).trim();
}

interface SharedChange {
  readonly path: string;
  readonly mode: string;
  readonly blob: string;
}

/** Describe the proposed new blobs independently of the later fence acquisition. */
export async function describeSharedChanges(
  repo: string,
  base: string,
  commit: string,
): Promise<
  { readonly digest: string; readonly changes: readonly SharedChange[] }
> {
  requireObjectId(base);
  requireObjectId(commit);
  const raw = decoder.decode(
    await gitBytes(repo, [
      "diff-tree",
      "--no-commit-id",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "-r",
      "-z",
      base,
      commit,
      "--",
    ]),
  );
  const fields = raw.split("\0").slice(0, -1);
  const changes: SharedChange[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const metadata = fields[index].match(
      /^:[0-9]{6} ([0-9]{6}) [0-9a-f]{40} ([0-9a-f]{40}) [ADMT]$/u,
    );
    const path = fields[index + 1];
    if (!metadata || !path || !pathToken.test(path)) {
      throw new Error("unsupported change in proposed commit");
    }
    changes.push({ path, mode: metadata[1], blob: metadata[2] });
  }
  changes.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  );
  return { digest: canonicalDigest(changes), changes };
}

function channelOf(request: SharedRequest): PublicationChannel | null {
  if (request.producer === "release") return request.identity.channel;
  if (request.producer === "hold") return request.channel;
  return null;
}

function channelConfiguration(
  state: SharedState,
  channel: PublicationChannel,
): SharedChannel {
  const config = state.channels[channel];
  if (!config) {
    throw new Error(`channel ${channel} is outside the shared snapshot`);
  }
  return config;
}

function allowedPath(
  state: SharedState,
  request: SharedRequest,
  path: string,
): boolean {
  switch (request.producer) {
    case "release":
    case "hold":
      return channelConfiguration(state, channelOf(request)!).paths.includes(
        path,
      );
    case "notifications":
      return path === notificationFeedPath(request.channel ?? "stable");
    case "flasco":
      return path === "experiments/experiments.json";
    case "legacy":
      return /^browser\/[0-9]+\.[0-9]+\.[0-9]+\/(?:WINNT|Linux|Darwin)\/(?:x86_64|aarch64)\/update\.xml$/u
        .test(path) ||
        /^systemAddon\/xml\/[0-9]+\.[0-9]+\.[0-9]+\/(?:WINNT|Linux|Darwin)\/update\.xml$/u
          .test(path);
    case "site":
      return ["index.html", "README.md", "notifications/README.md"].includes(
        path,
      );
  }
}

function checkConfiguration(config: SharedConfiguration): void {
  const origin = new URL(config.publicOrigin);
  if (origin.protocol !== "https:" || origin.origin !== config.publicOrigin) {
    throw new Error("expected a canonical HTTPS public origin");
  }
  requireIdentifier(config.deploymentTarget, "deployment target");
  const entries = Object.entries(config.channels);
  if (entries.length === 0) {
    throw new Error("shared channel inventory is empty");
  }
  for (const [channel, configured] of entries) {
    if (!CHANNELS.some((supported) => channel === supported)) {
      throw new Error(`unknown configured channel ${channel}`);
    }
    const owned = TARGETS.map(([platform, arch]) =>
      `browser/${channel}/${platform}/${arch}/update.xml`
    );
    if (
      configured.paths.length === 0 ||
      new Set(configured.paths).size !== configured.paths.length ||
      configured.paths.some((path) => !owned.includes(path)) ||
      (channel === "stable" && configured.paths.length !== owned.length)
    ) throw new Error(`invalid endpoint inventory for ${channel}`);
    if (parsePublicationState(configured.publication).channel !== channel) {
      throw new Error(`wrong channel publication state for ${channel}`);
    }
  }
}

function checkRelease(state: SharedState, identity: CandidateIdentity): void {
  const { publication } = channelConfiguration(state, identity.channel);
  if (publication.hold !== null) {
    throw new Error("publication channel is on hold");
  }
  if (
    !publication.active ||
    !same(identity, publication.active.identity) ||
    publication.active.steps.at(-1)?.stage !== "released"
  ) throw new Error("release must match a prepared channel candidate");
}

async function expectEndpoints(
  repo: string,
  state: SharedState,
  commit: string,
  request?: SharedRequest,
): Promise<Record<string, EndpointExpectation>> {
  const entries = Object.entries(state.channels);
  const allPaths = entries.flatMap(([, { paths }]) => paths);
  const listing = decoder.decode(
    await gitBytes(repo, [
      "ls-tree",
      "-r",
      "-z",
      commit,
      "--",
      ...allPaths,
    ]),
  );
  const blobs = new Map<string, string>();
  for (const item of listing.split("\0").filter(Boolean)) {
    const match = item.match(/^100644 blob ([0-9a-f]{40})\t(.+)$/u);
    if (match) blobs.set(match[2], match[1]);
  }
  const hashes = new Map(
    await Promise.all(allPaths.map(async (path) => {
      const blob = blobs.get(path);
      if (!blob) {
        throw new Error(`shared snapshot missing regular XML file ${path}`);
      }
      return [
        path,
        sha256(await gitBytes(repo, ["cat-file", "blob", blob])),
      ] as const;
    })),
  );
  return Object.fromEntries(entries.map(([channel, { paths, publication }]) => [
    channel,
    {
      digest: canonicalDigest(
        Object.fromEntries(paths.map((path) => [path, hashes.get(path)])),
      ),
      generation:
        request?.producer === "release" && request.identity.channel === channel
          ? request.identity.generation
          : publication.published?.identity.generation ?? 1,
      hold: publication.hold !== null ||
        (request?.producer === "hold" && request.channel === channel),
    },
  ]));
}

function withPublication(
  state: SharedState,
  publication: ChannelPublicationState,
): SharedState {
  const channel = publication.channel;
  return {
    ...state,
    channels: {
      ...state.channels,
      [channel]: { ...channelConfiguration(state, channel), publication },
    },
  };
}

function advance(
  current: ChannelPublicationState,
  identity: CandidateIdentity,
  evidence: PublicationEvidence,
): ChannelPublicationState {
  return advancePublication(current, {
    expectedRevision: current.revision,
    identity,
    evidence,
  }).state;
}

async function publishCommit(
  repo: string,
  state: SharedState,
  active: ActiveTransaction,
  commit: string,
): Promise<SharedState> {
  if (active.commit === commit) return state;
  if (active.commit !== null) {
    throw new Error("transaction already owns an exact commit");
  }
  requireObjectId(commit);
  const lineage = await git(repo, [
    "rev-list",
    "--parents",
    "--max-count=1",
    commit,
  ]);
  if (lineage !== `${commit} ${active.base}` || active.base !== state.main) {
    throw new Error(
      "proposed commit must have the fenced main as its only parent",
    );
  }
  const { digest, changes } = await describeSharedChanges(
    repo,
    active.base,
    commit,
  );
  if (
    changes.length === 0 ||
    changes.some(({ mode, path }) =>
      mode !== "100644" || !allowedPath(state, active.request, path)
    )
  ) throw new Error("proposed commit has an empty or unauthorized path change");
  if (digest !== active.request.changesDigest) {
    throw new Error("proposed commit differs from the enqueued change digest");
  }
  const { request } = active;
  if (request.producer === "notifications" && request.channel !== undefined) {
    const payload = await gitBytes(repo, ["cat-file", "blob", changes[0].blob]);
    validateNotificationPayload(payload, request.channel);
  }
  const endpoints = await expectEndpoints(repo, state, commit, request);
  let updated = state;
  if (request.producer === "release") {
    checkRelease(state, request.identity);
    const channel = request.identity.channel;
    updated = withPublication(
      state,
      advance(
        channelConfiguration(state, channel).publication,
        request.identity,
        {
          stage: "xml-committed",
          baseCommit: active.base,
          observedBaseCommit: state.main,
          parentCommit: active.base,
          updatesCommit: commit,
          endpointSetDigest: endpoints[channel].digest,
        },
      ),
    );
  }
  if (request.producer === "hold") {
    const { publication } = channelConfiguration(state, request.channel);
    if (publication.hold === null) {
      updated = withPublication(
        state,
        placePublicationHold(publication, {
          channel: request.channel,
          expectedRevision: publication.revision,
          reason: request.reason,
          proofDigest: request.proofDigest,
        }).state,
      );
    }
  }
  return {
    ...updated,
    main: commit,
    active: { ...active, commit, endpoints },
  };
}

function orderedProofs(proofs: readonly ChannelProof[]): ChannelProof[] {
  return [...proofs].sort((left, right) =>
    left.report.channel.localeCompare(right.report.channel)
  );
}

function completeTransaction(
  state: SharedState,
  active: ActiveTransaction,
  proofs: readonly ChannelProof[],
): SharedState {
  const attempt = active.attempts.at(-1);
  const receipt = attempt?.receipt;
  if (
    !active.commit || !active.endpoints || receipt?.result !== "complete" ||
    attempt?.publicFailureDigest !== null
  ) {
    throw new Error("transaction requires a complete deployment");
  }
  const ordered = orderedProofs(proofs);
  if (
    !same(
      ordered.map(({ report }) => report.channel),
      Object.keys(active.endpoints).sort(),
    )
  ) {
    throw new Error("public proof must cover every channel exactly once");
  }
  for (const { report, proofDigest } of ordered) {
    const expected = active.endpoints[report.channel];
    if (
      report.schemaVersion !== 1 ||
      report.generation !== expected.generation ||
      report.hold !== expected.hold ||
      report.publicOrigin !== state.publicOrigin ||
      report.deploymentTarget !== state.deploymentTarget ||
      report.updatesCommit !== active.commit ||
      report.deploymentId !== receipt.deploymentId ||
      report.endpointSetDigest !== expected.digest ||
      proofDigest !== canonicalDigest(report)
    ) {
      throw new Error(
        `public deployment proof differs for channel ${report.channel}`,
      );
    }
  }
  let updated = state;
  if (active.request.producer === "release") {
    const { identity } = active.request;
    const { publication } = channelConfiguration(state, identity.channel);
    const channelProof = ordered.find(({ report }) =>
      report.channel === identity.channel
    )!;
    const deployed = advance(publication, identity, {
      stage: "deployed",
      result: "complete",
      updatesCommit: active.commit,
      deploymentId: receipt.deploymentId,
      proofDigest: receipt.proofDigest,
    });
    updated = withPublication(
      state,
      advance(deployed, identity, {
        stage: "publicly-verified",
        result: "complete",
        updatesCommit: active.commit,
        deploymentId: receipt.deploymentId,
        endpointSetDigest: channelProof.report.endpointSetDigest,
        proofDigest: channelProof.proofDigest,
      }),
    );
  }
  return {
    ...updated,
    active: null,
    completed: [...state.completed, {
      request: active.request,
      fence: active.fence,
      commit: active.commit,
      deploymentId: receipt.deploymentId,
      verificationDigest: canonicalDigest(ordered),
    }],
  };
}

function updateAttempt(
  state: SharedState,
  active: ActiveTransaction,
  attempt: DeploymentAttempt,
): SharedState {
  return {
    ...state,
    active: {
      ...active,
      attempts: [...active.attempts.slice(0, -1), attempt],
    },
  };
}

function transition(
  repo: string,
  state: SharedState,
  command: SharedCommand,
): SharedState | Promise<SharedState> {
  if (command.kind === "enqueue") {
    const { request } = command;
    requireIdentifier(request.id, "request ID");
    requireDigest(request.changesDigest);
    if (
      !["release", "hold", "notifications", "flasco", "legacy", "site"]
        .includes(request.producer)
    ) {
      throw new Error("unknown shared publication producer");
    }
    if (
      request.producer === "notifications" && request.channel !== undefined &&
      !isSnapshotNotificationChannel(request.channel)
    ) throw new Error("invalid snapshot notification channel");
    const previous = [
      ...state.queue,
      ...(state.active ? [state.active.request] : []),
      ...state.completed.map(({ request }) => request),
    ].find(({ id }) => id === request.id);
    if (previous) {
      if (!same(previous, request)) {
        throw new Error("request ID already has different input");
      }
      return state;
    }
    if (request.producer === "release") {
      checkRelease(state, request.identity);
      if (
        [state.active?.request, ...state.queue].some((pending) =>
          pending && channelOf(pending) === request.identity.channel
        )
      ) throw new Error("channel already has a queued release or hold");
    }
    if (request.producer === "hold") {
      channelConfiguration(state, request.channel);
      requireIdentifier(request.reason, "hold reason");
      requireDigest(request.proofDigest);
    }
    return { ...state, queue: [...state.queue, request] };
  }
  if (command.kind === "claim") {
    if (state.active?.request.id === command.id) return state;
    if (state.active) {
      throw new Error("another transaction holds the deployment fence");
    }
    if (state.completed.some(({ request }) => request.id === command.id)) {
      return state;
    }
    const request = state.queue[0];
    if (!request || request.id !== command.id) {
      throw new Error("only the queue head can claim");
    }
    if (request.producer === "release") checkRelease(state, request.identity);
    const fence = state.lastFence + 1;
    if (!Number.isSafeInteger(fence)) {
      throw new Error("deployment fence counter exhausted");
    }
    return {
      ...state,
      lastFence: fence,
      queue: state.queue.slice(1),
      active: {
        request,
        fence,
        base: state.main,
        commit: null,
        endpoints: null,
        attempts: [],
      },
    };
  }
  const active = state.active;
  if (!active || command.fence !== active.fence) {
    const finished = state.completed.find(({ fence }) =>
      fence === command.fence
    );
    if (
      finished && command.kind === "complete" &&
      finished.verificationDigest ===
        canonicalDigest(orderedProofs(command.proofs))
    ) return state;
    throw new Error("command does not own the active deployment fence");
  }
  if (command.kind === "publish-commit") {
    return publishCommit(repo, state, active, command.commit);
  }
  if (!active.commit) {
    throw new Error("publish the fenced commit before deployment");
  }
  const attempt = active.attempts.at(-1);
  if (command.kind === "begin-deploy") {
    if (attempt?.sequence === command.sequence) return state;
    if (attempt?.receipt === null) {
      throw new Error("deployment attempt is still pending");
    }
    if (
      attempt?.receipt.result === "complete" &&
      attempt.publicFailureDigest === null
    ) {
      throw new Error(
        "reconcile the complete deployment with public verification",
      );
    }
    if (command.sequence !== (attempt?.sequence ?? 0) + 1) {
      throw new Error("deployment sequence must follow the latest attempt");
    }
    return {
      ...state,
      active: {
        ...active,
        attempts: [
          ...active.attempts,
          {
            sequence: command.sequence,
            receipt: null,
            publicFailureDigest: null,
          },
        ],
      },
    };
  }
  if (command.kind === "record-deploy") {
    if (attempt?.sequence !== command.sequence) {
      throw new Error("deployment attempt is stale or missing");
    }
    const { receipt } = command;
    if (attempt.receipt !== null) {
      if (same(attempt.receipt, receipt)) return state;
      throw new Error("deployment attempt already has a different receipt");
    }
    requireIdentifier(receipt.deploymentId, "deployment ID");
    requireDigest(receipt.proofDigest);
    if (
      receipt.updatesCommit !== active.commit ||
      receipt.deploymentTarget !== state.deploymentTarget ||
      !["complete", "partial", "failed"].includes(receipt.result) ||
      active.attempts.some((previous) =>
        previous.receipt?.deploymentId === receipt.deploymentId
      )
    ) throw new Error("deployment receipt differs from the fenced transaction");
    return updateAttempt(state, active, { ...attempt, receipt });
  }
  if (command.kind === "record-public-failure") {
    if (
      attempt?.sequence !== command.sequence ||
      attempt.receipt?.result !== "complete" ||
      attempt.receipt.deploymentId !== command.deploymentId
    ) {
      throw new Error(
        "public failure does not match the current complete deployment",
      );
    }
    requireDigest(command.proofDigest);
    if (attempt.publicFailureDigest === command.proofDigest) return state;
    if (attempt.publicFailureDigest !== null) {
      throw new Error("different public failure proof");
    }
    return updateAttempt(state, active, {
      ...attempt,
      publicFailureDigest: command.proofDigest,
    });
  }
  if (command.kind === "complete") {
    return completeTransaction(state, active, command.proofs);
  }
  throw new Error("unknown shared publication command");
}

/**
 * Offline adapter for a dedicated local bare repository with no remotes.
 * Production Git and Pages calls are outside this module.
 */
export async function openSharedPublicationQueue(repo: string) {
  if (
    await git(repo, ["rev-parse", "--is-bare-repository"]) !== "true" ||
    await git(repo, ["remote"]) !== ""
  ) {
    throw new Error(
      "shared queue simulation requires a local bare repository without remotes",
    );
  }

  async function read(): Promise<SharedSnapshot> {
    const refs = await git(repo, [
      "for-each-ref",
      "--format=%(refname)%09%(objectname)%09%(symref)",
      STATE_REF,
      MAIN_REF,
    ]);
    const objects = new Map<string, string>();
    for (const entry of refs.split("\n")) {
      const [ref, objectId, symbolicTarget] = entry.split("\t");
      if (ref !== STATE_REF && ref !== MAIN_REF) continue;
      if (symbolicTarget) {
        throw new Error("symbolic refs are forbidden in the simulation");
      }
      requireObjectId(objectId);
      objects.set(ref, objectId);
    }
    const objectId = objects.get(STATE_REF);
    const main = objects.get(MAIN_REF);
    if (!objectId || !main) {
      throw new Error("shared publication simulation is not initialized");
    }
    const state = JSON.parse(
      await git(repo, ["cat-file", "blob", objectId]),
    ) as SharedState;
    if (state.schemaVersion !== 1) {
      throw new Error("unsupported shared queue schema");
    }
    checkConfiguration(state);
    if (state.main !== main) {
      throw new Error("simulated main drifted outside the deployment fence");
    }
    return { objectId, state };
  }

  async function write(
    state: SharedState,
    previous?: SharedSnapshot,
  ): Promise<SharedSnapshot> {
    const objectId = await git(
      repo,
      ["hash-object", "-w", "--stdin"],
      canonicalJson(state),
    );
    const updates = previous
      ? [
        `update ${STATE_REF} ${objectId} ${previous.objectId}`,
        state.main === previous.state.main
          ? `verify ${MAIN_REF} ${state.main}`
          : `update ${MAIN_REF} ${state.main} ${previous.state.main}`,
      ]
      : [`create ${STATE_REF} ${objectId}`, `create ${MAIN_REF} ${state.main}`];
    try {
      await git(
        repo,
        ["update-ref", "--no-deref", "--stdin"],
        ["start", ...updates, "prepare", "commit", ""].join("\n"),
      );
    } catch (error) {
      throw new Error("shared publication CAS failed", { cause: error });
    }
    return { objectId, state };
  }

  return {
    read,
    async initialize(
      main: string,
      configuration: SharedConfiguration,
    ): Promise<SharedSnapshot> {
      requireObjectId(main);
      checkConfiguration(configuration);
      const state: SharedState = {
        ...configuration,
        schemaVersion: 1,
        main,
        lastFence: 0,
        queue: [],
        active: null,
        completed: [],
      };
      await expectEndpoints(repo, state, main);
      return write(state);
    },
    async apply(objectId: string, command: SharedCommand): Promise<{
      changed: boolean;
      snapshot: SharedSnapshot;
    }> {
      const previous = await read();
      if (previous.objectId !== objectId) {
        throw new Error("shared publication CAS is stale");
      }
      const state = await transition(repo, previous.state, command);
      return state === previous.state
        ? { changed: false, snapshot: previous }
        : { changed: true, snapshot: await write(state, previous) };
    },
  };
}

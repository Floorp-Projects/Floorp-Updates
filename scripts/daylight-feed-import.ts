// SPDX-License-Identifier: MPL-2.0
// Validate and import signed-off Daylight update offers. The importer treats
// schedule and workflow_dispatch only as wake-ups: release and proof metadata
// are rediscovered from public GitHub state on every run.

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const RELEASE_FEED_SCHEMA = "floorp-daylight-release-feed-v1";
export const UPDATE_FEED_SCHEMA = "floorp-daylight-update-feed-v1";
export const FEED_ASSET = "daylight-update-feed.json";
export const MAX_FEED_BYTES = 64 * 1024;
export const MAX_MAR_ASSET_BYTES = 512 * 1024 * 1024;
export const PRODUCER_REPOSITORY_ID = 437505831;
export const UPDATES_REPOSITORY_ID = "576863343";
export const PRODUCER_WORKFLOW_ID = 461347241;
export const PRODUCER_WORKFLOW_PATH = ".github/workflows/daylight-deliver.yml";
export const PUBLIC_BASE = "https://updates.floorp.app/";
export const REQUIRED_NATIVE_QUALIFICATION =
  "positive-version-to-version-cross-channel-negative-v1";

export const PRODUCT_ASSETS = [
  "floorp-daylight-linux-x86_64.tar.xz",
  "floorp-daylight-macOS-universal.dmg",
  "floorp-daylight-windows-x86_64.installer.exe",
  "floorp-daylight-linux-full.mar",
  "floorp-daylight-mac-full.mar",
  "floorp-daylight-windows-full.mar",
] as const;

export const TARGETS = {
  linux: {
    asset: "floorp-daylight-linux-full.mar",
    endpoints: ["browser/daylight/Linux/x86_64/update.xml"],
  },
  windows: {
    asset: "floorp-daylight-windows-full.mar",
    endpoints: ["browser/daylight/WINNT/x86_64/update.xml"],
  },
  mac: {
    asset: "floorp-daylight-mac-full.mar",
    endpoints: [
      "browser/daylight/Darwin/x86_64/update.xml",
      "browser/daylight/Darwin/aarch64/update.xml",
    ],
  },
} as const;

export const DAYLIGHT_ENDPOINTS = [
  "browser/daylight/WINNT/x86_64/update.xml",
  "browser/daylight/Linux/x86_64/update.xml",
  "browser/daylight/Darwin/x86_64/update.xml",
  "browser/daylight/Darwin/aarch64/update.xml",
] as const;
export const UNSUPPORTED_ENDPOINT = "browser/daylight/Linux/aarch64/update.xml";
export const EMPTY_OFFER_XML =
  '<?xml version="1.0" encoding="UTF-8"?>\n<updates />\n';

const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/u;
const MACHINE_PATTERN =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-daylight\.([1-9][0-9]{0,4})$/u;
const TAG_PATTERN =
  /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-daylight\.([1-9][0-9]{0,4})$/u;
const GECKO_PATTERN =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\.(0|[1-9][0-9]*))?(?:b[1-9][0-9]*)?$/u;
const UUID_V7_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DISPLAY_PATTERN =
  /^Floorp Daylight Snapshot ([0-9]{4})-([0-9]{2})-([0-9]{2})(?: \(revision [1-9][0-9]*\))?$/u;
const TIMESTAMP_PATTERN =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/u;
const OFFER_PATTERN =
  /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<updates>\n[ ]{2}<update type="minor" displayVersion="([^"]*)" appVersion="([^"]*)" platformVersion="([^"]*)" buildID="([^"]*)" appVersion2="([^"]*)" buildID2="([^"]*)" detailsURL="([^"]*)">\n[ ]{4}<patch type="complete" URL="([^"]*)" size="([^"]*)" hashFunction="([^"]*)" hashValue="([^"]*)"\/>\n[ ]{2}<\/update>\n<\/updates>\n$/u;

const STABLE_WORKFLOWS = [
  ".github/workflows/update-stable-updatexml-files.yml",
  ".github/workflows/update-stable-updatexml-files-v2.yml",
  ".github/workflows/deliver-updates-to-floorp-browser.yml",
] as const;

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

function fail(message: string): never {
  throw new ValidationError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${label} must be an object`);
  return value;
}

function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (
    actual.length !== expected.length ||
    actual.some((key, index) => key !== expected[index])
  ) {
    fail(`${label} must contain exactly the required top-level fields`);
  }
}

function stringValue(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    fail(`${label} must be a non-empty string`);
  }
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    fail(`${label} must be a positive safe integer`);
  }
  return value;
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") fail(`${label} must be a boolean`);
  return value;
}

function parseTimestamp(value: unknown, label: string): number {
  const text = stringValue(value, label);
  if (!TIMESTAMP_PATTERN.test(text)) fail(`${label} must be a UTC timestamp`);
  const time = Date.parse(text);
  if (
    !Number.isFinite(time) ||
    new Date(time).toISOString().replace(/\.000Z$/u, "Z") !== text
  ) {
    fail(`${label} must be a real UTC timestamp`);
  }
  return time;
}

interface NodeCryptoHash {
  update(data: Uint8Array): NodeCryptoHash;
  digest(encoding: "hex"): string;
}

const nodeCrypto = globalThis.process.getBuiltinModule("node:crypto") as {
  createHash(algorithm: "sha256" | "sha512"): NodeCryptoHash;
};

export function sha256(data: string | Uint8Array): string {
  const hash = nodeCrypto.createHash("sha256");
  hash.update(typeof data === "string" ? encoder.encode(data) : data);
  return `sha256:${hash.digest("hex")}`;
}

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      fail("canonical JSON cannot contain a non-finite number");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${
      Object.keys(value).sort().map((key) => {
        const item = value[key];
        if (item === undefined) fail("canonical JSON cannot contain undefined");
        return `${JSON.stringify(key)}:${canonicalJson(item)}`;
      }).join(",")
    }}`;
  }
  fail("canonical JSON contains an unsupported value");
}

function machineParts(
  value: unknown,
  label = "Daylight machine version",
): number[] {
  const text = stringValue(value, label);
  const matched = MACHINE_PATTERN.exec(text);
  if (!matched) fail(`${label} has an invalid format`);
  const parts = matched.slice(1).map(Number);
  if (parts[3] > 65535) fail(`${label} exceeds the 16-bit sequence`);
  return parts;
}

function compareMachine(left: string, right: string): number {
  const a = machineParts(left);
  const b = machineParts(right);
  for (let index = 0; index < 4; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

function validDay(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

function validateDisplay(value: string): void {
  const matched = DISPLAY_PATTERN.exec(value);
  if (!matched) fail("displayVersion must be the Daylight snapshot date");
  if (!validDay(Number(matched[1]), Number(matched[2]), Number(matched[3]))) {
    fail("displayVersion must be a real UTC date");
  }
}

function validateBuildId(value: string): void {
  if (!/^[0-9]{14}$/u.test(value)) fail("buildID must be a UTC timestamp");
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const hour = Number(value.slice(8, 10));
  const minute = Number(value.slice(10, 12));
  const second = Number(value.slice(12, 14));
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  const roundTrip = date.toISOString().slice(0, 19).replace(/[-:T]/gu, "");
  if (!validDay(year, month, day) || roundTrip !== value) {
    fail("buildID must be a real UTC timestamp");
  }
}

function xmlAttribute(value: string): string {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (
      (code < 32 && character !== "\t" && character !== "\n" &&
        character !== "\r") ||
      (code >= 0xd800 && code <= 0xdfff) || code === 0xfffe || code === 0xffff
    ) fail("XML attribute contains an invalid XML character");
  }
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
    .replaceAll("\t", "&#9;")
    .replaceAll("\n", "&#10;")
    .replaceAll("\r", "&#13;");
}

interface ParsedOffer {
  type: string;
  displayVersion: string;
  appVersion: string;
  platformVersion: string;
  buildID: string;
  appVersion2: string;
  buildID2: string;
  detailsURL: string;
  patchType: string;
  patchURL: string;
  patchSize: string;
  patchHashFunction: string;
  patchHash: string;
}

function parseOffer(xml: string, label = "update XML"): ParsedOffer {
  if (xml.includes("\u0000") || /<!doctype|<!entity/iu.test(xml)) {
    fail(`${label} contains forbidden XML markup`);
  }
  const matched = OFFER_PATTERN.exec(xml);
  if (!matched) fail(`${label} is foreign or malformed XML`);
  const [
    ,
    displayVersion,
    appVersion,
    platformVersion,
    buildID,
    appVersion2,
    buildID2,
    detailsURL,
    patchURL,
    patchSize,
    patchHashFunction,
    patchHash,
  ] = matched;
  return {
    type: "minor",
    displayVersion,
    appVersion,
    platformVersion,
    buildID,
    appVersion2,
    buildID2,
    detailsURL,
    patchType: "complete",
    patchURL,
    patchSize,
    patchHashFunction,
    patchHash,
  };
}

function renderOffer(offer: ParsedOffer): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<updates>\n` +
    `  <update type="minor" displayVersion="${
      xmlAttribute(offer.displayVersion)
    }" appVersion="${xmlAttribute(offer.appVersion)}" platformVersion="${
      xmlAttribute(offer.platformVersion)
    }" buildID="${xmlAttribute(offer.buildID)}" appVersion2="${
      xmlAttribute(offer.appVersion2)
    }" buildID2="${xmlAttribute(offer.buildID2)}" detailsURL="${
      xmlAttribute(offer.detailsURL)
    }">\n` +
    `    <patch type="complete" URL="${
      xmlAttribute(offer.patchURL)
    }" size="${offer.patchSize}" hashFunction="${
      xmlAttribute(offer.patchHashFunction)
    }" hashValue="${xmlAttribute(offer.patchHash)}"/>\n` +
    `  </update>\n` +
    `</updates>\n`;
}

function validateOfferShape(
  offer: ParsedOffer,
  version: string,
  asset: string,
  xml: string,
): void {
  validateDisplay(offer.displayVersion);
  validateBuildId(offer.buildID);
  machineParts(version);
  const releaseUrl = "https://github.com/Floorp-Projects/Floorp/releases";
  if (
    offer.type !== "minor" || !GECKO_PATTERN.test(offer.appVersion) ||
    offer.appVersion !== offer.platformVersion ||
    !UUID_V7_PATTERN.test(offer.buildID2) ||
    offer.appVersion2 !== version ||
    offer.detailsURL !== `${releaseUrl}/tag/v${version}` ||
    offer.patchType !== "complete" ||
    offer.patchURL !== `${releaseUrl}/download/v${version}/${asset}` ||
    offer.patchHashFunction !== "sha512" ||
    !/^[1-9][0-9]*$/u.test(offer.patchSize) ||
    !/^[0-9a-f]{128}$/u.test(offer.patchHash)
  ) {
    fail(
      "update XML version, channel, endpoint, hash, size or filename is invalid",
    );
  }
  if (renderOffer(offer) !== xml) {
    fail("update XML differs from canonical producer bytes");
  }
}

export interface EndpointRecord {
  target: string;
  asset: string;
  version: string;
  xml: string;
  sha256: string;
}

export interface ReleaseFeed {
  schema: typeof RELEASE_FEED_SCHEMA;
  release: number;
  commit: string;
  files: Record<string, [number, string]>;
  update_feed: {
    schema: typeof UPDATE_FEED_SCHEMA;
    channel: "daylight";
    tag: string;
    endpoints: Record<string, EndpointRecord>;
  };
}

function endpointOwner(path: string): keyof typeof TARGETS | null {
  for (const [target, definition] of Object.entries(TARGETS)) {
    if ((definition.endpoints as readonly string[]).includes(path)) {
      return target as keyof typeof TARGETS;
    }
  }
  return null;
}

function validateEndpoint(
  path: string,
  value: unknown,
  version: string,
  files: Record<string, [number, string]>,
): EndpointRecord {
  const row = record(value, `endpoint ${path}`);
  exactKeys(
    row,
    ["target", "asset", "version", "xml", "sha256"],
    `endpoint ${path}`,
  );
  const owner = endpointOwner(path);
  if (!owner) fail(`endpoint ${path} is not an approved Daylight endpoint`);
  const entry = {
    target: stringValue(row.target, `endpoint ${path}.target`),
    asset: stringValue(row.asset, `endpoint ${path}.asset`),
    version: stringValue(row.version, `endpoint ${path}.version`),
    xml: stringValue(row.xml, `endpoint ${path}.xml`),
    sha256: stringValue(row.sha256, `endpoint ${path}.sha256`),
  };
  if (entry.target !== owner || entry.asset !== TARGETS[owner].asset) {
    fail(`endpoint ownership mismatch for ${path}`);
  }
  if (entry.version !== version) {
    fail(`endpoint version differs from the update feed tag for ${path}`);
  }
  const raw = encoder.encode(entry.xml);
  if (sha256(raw) !== entry.sha256) fail(`endpoint hash mismatch for ${path}`);
  const offer = parseOffer(entry.xml, `endpoint ${path}`);
  validateOfferShape(offer, version, entry.asset, entry.xml);
  const size = Number(offer.patchSize);
  if (!Number.isSafeInteger(size) || files[entry.asset]?.[0] !== size) {
    fail(`endpoint size differs from the release asset for ${path}`);
  }
  return entry;
}

export function validateReleaseFeed(data: Uint8Array): ReleaseFeed {
  if (data.length > MAX_FEED_BYTES) {
    fail("Daylight release feed exceeds 64 KiB");
  }
  let text: string;
  try {
    text = decoder.decode(data);
  } catch {
    fail("Daylight release feed is not strict UTF-8 JSON");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("Daylight release feed is not valid JSON");
  }
  if (canonicalJson(parsed) !== text) {
    fail(
      "Daylight release feed must be canonical compact sorted-key JSON with no trailing newline",
    );
  }
  const root = record(parsed, "Daylight release feed");
  exactKeys(
    root,
    ["schema", "release", "commit", "files", "update_feed"],
    "Daylight release feed",
  );
  if (root.schema !== RELEASE_FEED_SCHEMA) {
    fail("Daylight release feed schema is invalid");
  }
  const release = positiveInteger(root.release, "Daylight release id");
  const commit = stringValue(root.commit, "Daylight release commit");
  if (!COMMIT_PATTERN.test(commit)) fail("Daylight release commit is invalid");

  const filesObject = record(root.files, "Daylight release files");
  exactKeys(filesObject, PRODUCT_ASSETS, "Daylight release files");
  const files: Record<string, [number, string]> = {};
  for (const name of PRODUCT_ASSETS) {
    const value = filesObject[name];
    if (!Array.isArray(value) || value.length !== 2) {
      fail(`file entry for ${name} must be [size, digest]`);
    }
    const size = positiveInteger(value[0], `file size for ${name}`);
    const digest = stringValue(value[1], `file digest for ${name}`);
    if (!SHA256_PATTERN.test(digest)) {
      fail(`file digest for ${name} is invalid`);
    }
    files[name] = [size, digest];
  }

  const update = record(root.update_feed, "Daylight update feed");
  exactKeys(
    update,
    ["schema", "channel", "tag", "endpoints"],
    "Daylight update feed",
  );
  if (update.schema !== UPDATE_FEED_SCHEMA) {
    fail("Daylight update feed schema is invalid");
  }
  if (update.channel !== "daylight") {
    fail("Daylight update feed channel is invalid");
  }
  const tag = stringValue(update.tag, "Daylight update feed tag");
  const tagMatch = TAG_PATTERN.exec(tag);
  if (!tagMatch) fail("Daylight update feed tag is invalid");
  const version = tag.slice(1);
  machineParts(version, "Daylight update feed tag");

  const endpointsObject = record(update.endpoints, "Daylight update endpoints");
  exactKeys(endpointsObject, DAYLIGHT_ENDPOINTS, "Daylight update endpoints");
  const endpoints: Record<string, EndpointRecord> = {};
  for (const path of DAYLIGHT_ENDPOINTS) {
    endpoints[path] = validateEndpoint(
      path,
      endpointsObject[path],
      version,
      files,
    );
  }
  const geckoVersions = new Set(
    Object.values(endpoints).map((entry) => parseOffer(entry.xml).appVersion),
  );
  if (geckoVersions.size !== 1) {
    fail("inconsistent per-platform Gecko version in Daylight update XML");
  }
  if (
    endpoints["browser/daylight/Darwin/x86_64/update.xml"].xml !==
      endpoints["browser/daylight/Darwin/aarch64/update.xml"].xml
  ) fail("macOS endpoint pair must carry identical universal update XML");

  return {
    schema: RELEASE_FEED_SCHEMA,
    release,
    commit,
    files,
    update_feed: {
      schema: UPDATE_FEED_SCHEMA,
      channel: "daylight",
      tag,
      endpoints,
    },
  };
}

export interface ReleaseAssetSummary {
  id: number;
  name: string;
  size: number;
  digest: string;
  state: string;
  url: string;
  browser_download_url: string;
}

export interface ReleaseSummary {
  id: number;
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  immutable: boolean;
  target_commitish: string;
  published_at: string;
  assets: ReleaseAssetSummary[];
}

function readAsset(value: unknown): ReleaseAssetSummary {
  const row = record(value, "release asset");
  const id = positiveInteger(row.id, "release asset id");
  const digest = stringValue(
    row.digest,
    `release asset ${String(row.name)} digest`,
  );
  const url = stringValue(row.url, "release asset API URL");
  if (
    url !==
      `https://api.github.com/repos/Floorp-Projects/Floorp/releases/assets/${id}`
  ) {
    fail("release asset API asset URL differs from the validated asset id");
  }
  return {
    id,
    name: stringValue(row.name, "release asset name"),
    size: positiveInteger(row.size, `release asset ${String(row.name)} size`),
    digest,
    state: stringValue(row.state, `release asset ${String(row.name)} state`),
    url,
    browser_download_url: stringValue(
      row.browser_download_url,
      "release asset browser asset URL",
    ),
  };
}

function readRelease(value: unknown): ReleaseSummary {
  const row = record(value, "Daylight release");
  if (!Array.isArray(row.assets)) {
    fail("Daylight release assets must be an array");
  }
  const tagName = stringValue(row.tag_name, "Daylight release tag");
  const assets = row.assets.map(readAsset);
  for (const item of assets) {
    if (
      item.browser_download_url !==
        `https://github.com/Floorp-Projects/Floorp/releases/download/${tagName}/${item.name}`
    ) {
      fail(
        "release asset browser asset URL differs from the validated release",
      );
    }
  }
  return {
    id: positiveInteger(row.id, "Daylight release id"),
    tag_name: tagName,
    draft: booleanValue(row.draft, "Daylight release draft flag"),
    prerelease: booleanValue(
      row.prerelease,
      "Daylight release prerelease flag",
    ),
    immutable: booleanValue(row.immutable, "Daylight release immutable flag"),
    target_commitish: stringValue(
      row.target_commitish,
      "Daylight release commit",
    ),
    published_at: stringValue(
      row.published_at,
      "Daylight release publication time",
    ),
    assets,
  };
}

export type AssetInventory =
  | { kind: "legacy"; assets: Record<string, ReleaseAssetSummary> }
  | {
    kind: "offer";
    assets: Record<string, ReleaseAssetSummary>;
    feedAsset: ReleaseAssetSummary;
  };

export function classifyReleaseAssets(value: unknown): AssetInventory {
  const release = readRelease(value);
  const assets: Record<string, ReleaseAssetSummary> = {};
  const assetIds = new Set<number>();
  for (const item of release.assets) {
    if (assets[item.name]) fail("duplicate release asset name");
    if (assetIds.has(item.id)) fail("duplicate release asset id");
    assetIds.add(item.id);
    if (item.state !== "uploaded" || !SHA256_PATTERN.test(item.digest)) {
      fail(`release asset ${item.name} is incomplete or malformed`);
    }
    assets[item.name] = item;
  }
  const names = Object.keys(assets).sort();
  const products = [...PRODUCT_ASSETS].sort();
  if (
    names.length === products.length &&
    names.every((name, index) => name === products[index])
  ) {
    return { kind: "legacy", assets };
  }
  const offerNames = [...products, FEED_ASSET].sort();
  if (
    names.length !== offerNames.length ||
    names.some((name, index) => name !== offerNames[index])
  ) {
    fail(
      "Daylight release must contain exactly the six product assets plus daylight-update-feed.json",
    );
  }
  const feedAsset = assets[FEED_ASSET];
  if (feedAsset.size > MAX_FEED_BYTES) {
    fail("daylight-update-feed.json exceeds 64 KiB");
  }
  return { kind: "offer", assets, feedAsset };
}

export function selectNewestDaylightRelease(
  values: unknown,
  latestReleaseId: number,
): ReleaseSummary | null {
  if (!Array.isArray(values)) fail("release history must be an array");
  const rows: ReleaseSummary[] = [];
  for (const value of values) {
    const row = record(value, "release history row");
    const tag = typeof row.tag_name === "string" ? row.tag_name : "";
    if (!TAG_PATTERN.test(tag)) continue;
    // Drafts are incomplete release metadata and never represent a published
    // offer. Skip them before requiring publication time or asset digests.
    if (row.draft === true) continue;
    const release = readRelease(row);
    if (release.draft) continue;
    if (!release.prerelease) {
      fail(`Daylight release ${tag} is not a prerelease`);
    }
    if (!release.immutable) fail(`Daylight release ${tag} is not immutable`);
    if (release.id === latestReleaseId) continue;
    parseTimestamp(release.published_at, "Daylight release publication time");
    rows.push(release);
  }
  if (!rows.length) return null;
  rows.sort((left, right) =>
    parseTimestamp(right.published_at, "publication") -
    parseTimestamp(left.published_at, "publication")
  );
  if (rows.length > 1 && rows[0].published_at === rows[1].published_at) {
    fail("ambiguous newest Daylight release");
  }
  const newest = rows[0];
  const newestVersion = newest.tag_name.slice(1);
  for (const row of rows.slice(1)) {
    if (compareMachine(row.tag_name.slice(1), newestVersion) > 0) {
      fail("Daylight release history regressed; refusing a stale newest offer");
    }
  }
  return newest;
}

export interface ProofInput {
  artifact: unknown;
  run: unknown;
  releaseId: number;
  publishedAt: string;
  feedSize: number;
  feedDigest: string;
}

export function validateProofMetadata(input: ProofInput): void {
  const artifact = record(input.artifact, "Daylight proof artifact");
  const run = record(input.run, "Daylight proof workflow run");
  const expectedName = `daylight-feed-proof-v1-${input.releaseId}.json`;
  if (artifact.name !== expectedName) {
    fail("Daylight proof artifact name mismatch");
  }
  if (
    positiveInteger(artifact.size_in_bytes, "Daylight proof artifact size") !==
      input.feedSize
  ) {
    fail("Daylight proof artifact size differs from the release asset");
  }
  const digest = stringValue(artifact.digest, "Daylight proof artifact digest");
  if (!SHA256_PATTERN.test(digest) || digest !== input.feedDigest) {
    fail("Daylight proof artifact digest differs from the release asset");
  }
  if (artifact.expired !== false) fail("Daylight proof artifact is expired");
  const artifactRun = record(
    artifact.workflow_run,
    "Daylight proof artifact workflow_run",
  );
  const runId = positiveInteger(run.id, "Daylight proof run id");
  if (
    positiveInteger(artifactRun.id, "Daylight proof artifact run id") !== runId
  ) {
    fail("Daylight proof artifact run id mismatch");
  }
  const runSha = stringValue(run.head_sha, "Daylight proof run head SHA");
  if (!COMMIT_PATTERN.test(runSha) || artifactRun.head_sha !== runSha) {
    fail("Daylight proof artifact head SHA does not match the workflow run");
  }
  const repository = record(run.repository, "Daylight proof run repository");
  const headRepository = record(
    run.head_repository,
    "Daylight proof run head repository",
  );
  if (
    repository.id !== PRODUCER_REPOSITORY_ID ||
    headRepository.id !== PRODUCER_REPOSITORY_ID
  ) {
    fail("Daylight proof repository or head repository id mismatch");
  }
  if (run.event !== "schedule" || run.head_branch !== "main") {
    fail("Daylight proof must come from a schedule run on main");
  }
  if (run.run_attempt !== 1) fail("Daylight proof must come from attempt 1");
  if (
    run.workflow_id !== PRODUCER_WORKFLOW_ID ||
    run.path !== PRODUCER_WORKFLOW_PATH
  ) {
    fail("Daylight proof workflow id or path mismatch");
  }
  if (run.status !== "completed" || run.conclusion !== "success") {
    fail("Daylight proof run must be completed successful");
  }
  const published = parseTimestamp(
    input.publishedAt,
    "Daylight release publication time",
  );
  const created = parseTimestamp(
    artifact.created_at,
    "Daylight proof artifact creation time",
  );
  const updated = parseTimestamp(
    run.updated_at,
    "Daylight proof run update time",
  );
  if (created < published || created > updated) {
    fail(
      "Daylight proof artifact was not created between release publication and run completion",
    );
  }
}

export interface LineageInput {
  protected: boolean;
  mainSha: string;
  releaseCommit: string;
  runSha: string;
  releaseCompareStatus: string;
  runCompareStatus: string;
}

export function validateSourceLineage(input: LineageInput): void {
  if (input.protected !== true) fail("Floorp main must currently be protected");
  for (
    const [label, value] of [
      ["main", input.mainSha],
      ["release", input.releaseCommit],
      ["run", input.runSha],
    ] as const
  ) {
    if (!COMMIT_PATTERN.test(value)) fail(`${label} commit SHA is invalid`);
  }
  if (!["ahead", "identical"].includes(input.releaseCompareStatus)) {
    fail(
      "Daylight release commit must be an ancestor of current protected main",
    );
  }
  if (!["ahead", "identical"].includes(input.runCompareStatus)) {
    fail(
      "Daylight proof run commit must be an ancestor of current protected main",
    );
  }
}

export interface CandidateInput {
  release: unknown;
  latestReleaseId: number;
  feedBytes: Uint8Array;
  artifact: unknown;
  run: unknown;
  branch: { protected: boolean; sha: string };
  releaseCompareStatus: string;
  runCompareStatus: string;
  now: Date;
}

export interface VerifiedCandidate {
  release: ReleaseSummary;
  feed: ReleaseFeed;
  feedAsset: ReleaseAssetSummary;
  tag: string;
  version: string;
  withinRecoveryWindow: boolean;
}

export function validateCandidateBundle(
  input: CandidateInput,
): VerifiedCandidate {
  const release = readRelease(input.release);
  if (release.draft || !release.prerelease || !release.immutable) {
    fail(
      "detailed Daylight release must remain a published immutable prerelease",
    );
  }
  if (release.id === input.latestReleaseId) {
    fail("Latest must never be used as a Daylight offer");
  }
  const inventory = classifyReleaseAssets(release);
  if (inventory.kind !== "offer") {
    fail("Daylight release has no signed-off update feed offer");
  }
  const feed = validateReleaseFeed(input.feedBytes);
  if (feed.release !== release.id) {
    fail("feed release id differs from the immutable release");
  }
  if (feed.commit !== release.target_commitish) {
    fail("feed commit differs from the immutable release target commit");
  }
  if (feed.update_feed.tag !== release.tag_name) {
    fail("feed tag differs from the immutable release tag");
  }
  if (
    input.feedBytes.length !== inventory.feedAsset.size ||
    sha256(input.feedBytes) !== inventory.feedAsset.digest
  ) {
    fail("downloaded feed bytes differ from the release asset size or digest");
  }
  for (const name of PRODUCT_ASSETS) {
    const asset = inventory.assets[name];
    const expected = feed.files[name];
    if (!asset || asset.size !== expected[0] || asset.digest !== expected[1]) {
      fail(`release asset ${name} differs from the signed-off feed inventory`);
    }
  }
  validateProofMetadata({
    artifact: input.artifact,
    run: input.run,
    releaseId: release.id,
    publishedAt: release.published_at,
    feedSize: inventory.feedAsset.size,
    feedDigest: inventory.feedAsset.digest,
  });
  const run = record(input.run, "Daylight proof workflow run");
  validateSourceLineage({
    protected: input.branch.protected,
    mainSha: input.branch.sha,
    releaseCommit: release.target_commitish,
    runSha: stringValue(run.head_sha, "Daylight proof run head SHA"),
    releaseCompareStatus: input.releaseCompareStatus,
    runCompareStatus: input.runCompareStatus,
  });
  const published = parseTimestamp(
    release.published_at,
    "Daylight release publication time",
  );
  const age = input.now.getTime() - published;
  return {
    release,
    feed,
    feedAsset: inventory.feedAsset,
    tag: release.tag_name,
    version: release.tag_name.slice(1),
    withinRecoveryWindow: age >= 0 && age <= 24 * 60 * 60 * 1000,
  };
}

export interface MarAssetExpectation {
  id: number;
  name: string;
  size: number;
  sha256: string;
  sha512: string;
  url: string;
  endpoints: string[];
}

export function requiredMarAssets(
  candidate: VerifiedCandidate,
): MarAssetExpectation[] {
  const byAsset = new Map<string, MarAssetExpectation>();
  for (const endpoint of DAYLIGHT_ENDPOINTS) {
    const entry = candidate.feed.update_feed.endpoints[endpoint];
    if (!entry) fail(`missing validated endpoint ${endpoint}`);
    const offer = parseOffer(entry.xml, `endpoint ${endpoint}`);
    if (!/^[0-9a-f]{128}$/u.test(offer.patchHash)) {
      fail(`endpoint ${endpoint} has an invalid MAR SHA-512`);
    }
    const releaseAsset = candidate.release.assets.find((asset) =>
      asset.name === entry.asset
    );
    const inventory = candidate.feed.files[entry.asset];
    if (
      !releaseAsset || !inventory ||
      releaseAsset.size !== inventory[0] ||
      releaseAsset.digest !== inventory[1]
    ) {
      fail(`validated release inventory is inconsistent for ${entry.asset}`);
    }
    const patchSize = Number(offer.patchSize);
    if (!Number.isSafeInteger(patchSize) || patchSize !== releaseAsset.size) {
      fail(`XML patch size is inconsistent for ${entry.asset}`);
    }
    const existing = byAsset.get(entry.asset);
    if (existing) {
      if (
        existing.id !== releaseAsset.id ||
        existing.size !== releaseAsset.size ||
        existing.sha256 !== releaseAsset.digest ||
        existing.sha512 !== offer.patchHash
      ) {
        fail(`conflicting endpoint MAR expectations for ${entry.asset}`);
      }
      existing.endpoints.push(endpoint);
    } else {
      byAsset.set(entry.asset, {
        id: releaseAsset.id,
        name: entry.asset,
        size: releaseAsset.size,
        sha256: releaseAsset.digest,
        sha512: offer.patchHash,
        url: releaseAsset.url,
        endpoints: [endpoint],
      });
    }
  }
  const ordered: MarAssetExpectation[] = [];
  for (const target of Object.values(TARGETS)) {
    const row = byAsset.get(target.asset);
    if (!row) fail(`missing MAR expectation for ${target.asset}`);
    ordered.push(row);
  }
  if (ordered.length !== byAsset.size) {
    fail("unexpected MAR asset in validated endpoint inventory");
  }
  if (new Set(ordered.map((row) => row.id)).size !== ordered.length) {
    fail("duplicate release asset id in MAR verification inventory");
  }
  const covered = ordered.flatMap((row) => row.endpoints).sort();
  if (
    covered.length !== DAYLIGHT_ENDPOINTS.length ||
    covered.some((endpoint, index) =>
      endpoint !== [...DAYLIGHT_ENDPOINTS].sort()[index]
    )
  ) {
    fail(
      "MAR verification inventory does not cover exactly the supported routes",
    );
  }
  return ordered;
}

export type MarAssetStreamer = (path: string) => Promise<Response>;

export async function verifyMarAssets(
  expectations: readonly MarAssetExpectation[],
  stream: MarAssetStreamer,
): Promise<void> {
  for (const expectation of expectations) {
    if (
      !Number.isSafeInteger(expectation.size) || expectation.size < 1 ||
      expectation.size > MAX_MAR_ASSET_BYTES
    ) {
      fail(`immutable MAR asset ${expectation.name} exceeded the size bound`);
    }
    const expectedUrl =
      `https://api.github.com/repos/Floorp-Projects/Floorp/releases/assets/${expectation.id}`;
    if (expectation.url !== expectedUrl) {
      fail(
        `immutable MAR asset ${expectation.name} asset URL differs from the validated inventory`,
      );
    }
    let response: Response;
    try {
      response = await stream(
        expectation.url.slice(
          "https://api.github.com/repos/Floorp-Projects/Floorp/".length,
        ),
      );
    } catch (error) {
      if (error instanceof ValidationError) throw error;
      fail(`immutable MAR asset ${expectation.name} download failed`);
    }
    try {
      if (response.status !== 200) {
        fail(
          `immutable MAR asset ${expectation.name} download returned HTTP ${response.status}`,
        );
      }
      const declaredText = response.headers.get("content-length");
      if (declaredText !== null) {
        const declared = Number(declaredText);
        if (
          !Number.isSafeInteger(declared) || declared < 0 ||
          declared > expectation.size
        ) {
          fail(
            `immutable MAR asset ${expectation.name} exceeded the size bound`,
          );
        }
      }
      if (!response.body) {
        fail(`immutable MAR asset ${expectation.name} had no response body`);
      }
      const reader = response.body.getReader();
      const sha256Hash = nodeCrypto.createHash("sha256");
      const sha512Hash = nodeCrypto.createHash("sha512");
      let length = 0;
      let finished = false;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.length;
          if (length > expectation.size) {
            fail(
              `immutable MAR asset ${expectation.name} exceeded the expected size`,
            );
          }
          sha256Hash.update(value);
          sha512Hash.update(value);
        }
        finished = true;
      } finally {
        if (!finished) {
          await reader.cancel().catch(() => undefined);
        }
      }
      if (length !== expectation.size) {
        fail(
          `immutable MAR asset ${expectation.name} size differs from the validated release asset`,
        );
      }
      if (`sha256:${sha256Hash.digest("hex")}` !== expectation.sha256) {
        fail(
          `immutable MAR asset ${expectation.name} SHA-256 differs from the validated release asset`,
        );
      }
      if (sha512Hash.digest("hex") !== expectation.sha512) {
        fail(
          `immutable MAR asset ${expectation.name} SHA-512 differs from the validated update XML`,
        );
      }
    } catch (error) {
      await cancelResponse(response);
      if (error instanceof ValidationError) throw error;
      fail(`immutable MAR asset ${expectation.name} download failed`);
    }
  }
}

async function verifyCandidateMarAssets(
  candidate: VerifiedCandidate,
  producer: GitHubReader,
): Promise<void> {
  if (!producer.stream) {
    fail("producer reader does not support bounded MAR asset streaming");
  }
  await verifyMarAssets(requiredMarAssets(candidate), producer.stream);
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

function parseExistingOffer(
  data: Uint8Array,
  endpoint: string,
  asset: string,
): ParsedOffer | null {
  if (bytesEqual(data, encoder.encode(EMPTY_OFFER_XML))) return null;
  if (data.length === 0 || data.length >= 1_000_000) {
    fail(`foreign or malformed update feed at ${endpoint}`);
  }
  let xml: string;
  try {
    xml = decoder.decode(data);
  } catch {
    fail(`foreign or malformed update feed at ${endpoint}`);
  }
  const offer = parseOffer(xml, endpoint);
  try {
    validateOfferShape(offer, offer.appVersion2, asset, xml);
  } catch (error) {
    if (error instanceof ValidationError) {
      fail(`foreign or malformed update feed at ${endpoint}`);
    }
    throw error;
  }
  return offer;
}

export interface EndpointWrite {
  path: string;
  bytes: Uint8Array;
}

export function planEndpointWrites(
  feed: ReleaseFeed,
  files: Readonly<Record<string, Uint8Array>>,
): EndpointWrite[] {
  const unsupported = files[UNSUPPORTED_ENDPOINT];
  if (
    !unsupported || !bytesEqual(unsupported, encoder.encode(EMPTY_OFFER_XML))
  ) {
    fail(
      "Linux aarch64 update feed must remain the exact empty unsupported offer",
    );
  }
  const writes: EndpointWrite[] = [];
  const version = feed.update_feed.tag.slice(1);
  for (const endpoint of DAYLIGHT_ENDPOINTS) {
    const entry = feed.update_feed.endpoints[endpoint];
    const desired = encoder.encode(entry.xml);
    const existing = files[endpoint] ?? encoder.encode(EMPTY_OFFER_XML);
    if (bytesEqual(existing, desired)) continue;
    const current = parseExistingOffer(existing, endpoint, entry.asset);
    if (current) {
      const comparison = compareMachine(current.appVersion2, version);
      if (comparison > 0) fail(`Stale Daylight feed at ${endpoint}`);
      if (comparison === 0) {
        fail(
          `Existing ${version} feed conflicts with the approved release at ${endpoint}`,
        );
      }
    }
    writes.push({ path: endpoint, bytes: desired });
  }
  return writes;
}

function endpointPath(root: string, endpoint: string): string {
  if (!(DAYLIGHT_ENDPOINTS as readonly string[]).includes(endpoint)) {
    fail(`refusing to write non-Daylight endpoint ${endpoint}`);
  }
  return `${root.replace(/\/+$/u, "")}/${endpoint}`;
}

function protectedEndpointPath(root: string, endpoint: string): string {
  if (
    !(DAYLIGHT_ENDPOINTS as readonly string[]).includes(endpoint) &&
    endpoint !== UNSUPPORTED_ENDPOINT
  ) {
    fail(`refusing to inspect non-Daylight endpoint ${endpoint}`);
  }
  return `${root.replace(/\/+$/u, "")}/${endpoint}`;
}

export async function applyEndpointWrites(
  root: string,
  writes: readonly EndpointWrite[],
): Promise<void> {
  for (const write of writes) {
    const path = endpointPath(root, write.path);
    let component = root.replace(/\/+$/u, "");
    for (const part of write.path.split("/")) {
      component = `${component}/${part}`;
      try {
        const stat = await Deno.lstat(component);
        if (stat.isSymlink) {
          fail(
            `refusing to write through a symlinked endpoint at ${write.path}`,
          );
        }
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) break;
        throw error;
      }
    }
    const parent = path.slice(0, path.lastIndexOf("/"));
    await Deno.mkdir(parent, { recursive: true });
    const temporary = `${path}.tmp-daylight`;
    let created = false;
    try {
      const file = await Deno.open(temporary, { createNew: true, write: true });
      created = true;
      try {
        let offset = 0;
        while (offset < write.bytes.length) {
          const written = await file.write(write.bytes.subarray(offset));
          if (written === 0) fail("could not finish writing Daylight endpoint");
          offset += written;
        }
      } finally {
        file.close();
      }
      await Deno.rename(temporary, path);
      created = false;
    } finally {
      if (created) {
        try {
          await Deno.remove(temporary);
        } catch {
          // Best-effort cleanup after a failed write or rename.
        }
      }
    }
  }
}

async function gitRaw(
  cwd: string,
  args: string[],
  check = true,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const output = await new Deno.Command("git", {
    args: ["-C", cwd, ...args],
    stdout: "piped",
    stderr: "piped",
    env: { GIT_TERMINAL_PROMPT: "0" },
  }).output();
  const result = {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr).trim(),
  };
  if (check && result.code !== 0) {
    fail(`git ${args[0]} failed: ${result.stderr}`);
  }
  return result;
}

async function git(
  cwd: string,
  args: string[],
  check = true,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const result = await gitRaw(cwd, args, check);
  return { ...result, stdout: result.stdout.trim() };
}

export function porcelainZPaths(status: string): string[] {
  if (!status) return [];
  if (!status.endsWith("\0")) fail("malformed git porcelain status terminator");
  const paths: string[] = [];
  for (const entry of status.slice(0, -1).split("\0")) {
    if (entry.length < 4 || entry[2] !== " ") {
      fail("malformed git porcelain status entry");
    }
    const xy = entry.slice(0, 2);
    if (xy.includes("R") || xy.includes("C")) {
      fail("renamed or copied git status entries are not trusted");
    }
    if (xy !== " M" && xy !== "??") {
      fail("unsupported git status entry for Daylight publication");
    }
    const path = entry.slice(3);
    const parts = path.split("/");
    if (
      path.startsWith("/") ||
      parts.some((part) => !part || part === "." || part === "..")
    ) {
      fail("foreign git status path for Daylight publication");
    }
    paths.push(path);
  }
  return paths;
}

async function readExactDaylightEndpointBytes(
  repo: string,
): Promise<Record<string, Uint8Array>> {
  const result: Record<string, Uint8Array> = {};
  for (const endpoint of [...DAYLIGHT_ENDPOINTS, UNSUPPORTED_ENDPOINT]) {
    const path = protectedEndpointPath(repo, endpoint);
    let stat: Deno.FileInfo;
    try {
      stat = await Deno.lstat(path);
    } catch {
      fail(`exact Daylight endpoint bytes are unavailable at ${endpoint}`);
    }
    if (stat.isSymlink || !stat.isFile) {
      fail(
        `exact Daylight endpoint bytes are not a regular file at ${endpoint}`,
      );
    }
    result[endpoint] = await Deno.readFile(path);
  }
  return result;
}

async function assertExactDaylightEndpointBytes(
  repo: string,
  expected: Readonly<Record<string, Uint8Array>>,
  phase: string,
): Promise<void> {
  const actual = await readExactDaylightEndpointBytes(repo);
  for (const [endpoint, expectedBytes] of Object.entries(expected)) {
    if (!bytesEqual(actual[endpoint], expectedBytes)) {
      fail(
        `exact Daylight endpoint bytes changed during ${phase}: ${endpoint}`,
      );
    }
  }
}

export interface PublishResult {
  status: "updated" | "noop";
  commit: string;
}

export async function commitAndPush(
  repo: string,
  message: string,
  paths: readonly string[],
  attempts = 5,
): Promise<PublishResult> {
  if (
    !paths.length ||
    paths.some((path) =>
      !(DAYLIGHT_ENDPOINTS as readonly string[]).includes(path)
    )
  ) {
    fail("commit paths must be exact supported Daylight endpoints");
  }
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 10) {
    fail("push retry count must be bounded between 1 and 10");
  }
  const expectedEndpointBytes = await readExactDaylightEndpointBytes(repo);
  const changed = porcelainZPaths(
    (await gitRaw(repo, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ])).stdout,
  );
  if (changed.some((path) => !paths.includes(path))) {
    fail("refusing to commit unexpected files with the Daylight feed");
  }
  const before = (await git(repo, ["rev-parse", "HEAD"])).stdout;
  if (!changed.length) return { status: "noop", commit: before };
  await git(repo, ["add", "--", ...paths]);
  const staged = (await git(repo, ["diff", "--cached", "--name-only"])).stdout
    .split("\n").filter(Boolean);
  if (!staged.length || staged.some((path) => !paths.includes(path))) {
    fail(
      "staged Daylight feed change does not match the approved endpoint set",
    );
  }
  await git(repo, [
    "-c",
    "user.name=github-actions[bot]",
    "-c",
    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
    "commit",
    "-m",
    message,
  ]);

  let lastError = "push rejected";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await assertExactDaylightEndpointBytes(
      repo,
      expectedEndpointBytes,
      `push attempt ${attempt + 1}`,
    );
    const push = await git(repo, ["push", "origin", "HEAD:main"], false);
    await git(repo, ["fetch", "--no-tags", "origin", "main"]);
    const remote = (await git(repo, ["rev-parse", "origin/main"])).stdout;
    let local = (await git(repo, ["rev-parse", "HEAD"])).stdout;
    if ((push.code === 0 || remote === local) && remote === local) {
      return { status: "updated", commit: local };
    }
    if (push.stderr) lastError = push.stderr;
    const rebase = await git(repo, [
      "-c",
      "user.name=github-actions[bot]",
      "-c",
      "user.email=41898282+github-actions[bot]@users.noreply.github.com",
      "rebase",
      "origin/main",
    ], false);
    if (rebase.code !== 0) {
      await git(repo, ["rebase", "--abort"], false);
      fail(
        `Daylight feed conflicts with a concurrent main update; manual reconciliation required: ${rebase.stderr}`,
      );
    }
    await assertExactDaylightEndpointBytes(
      repo,
      expectedEndpointBytes,
      "non-force rebase",
    );
    local = (await git(repo, ["rev-parse", "HEAD"])).stdout;
    if (local === remote) return { status: "noop", commit: local };
  }
  fail(
    `could not publish Daylight feed without force pushing or losing concurrent changes: ${lastError}`,
  );
}

export function busyStableRuns(
  values: readonly { path?: unknown; status?: unknown }[],
): string[] {
  const active = new Set([
    "queued",
    "in_progress",
    "requested",
    "waiting",
    "pending",
  ]);
  const result = new Set<string>();
  for (const run of values) {
    if (
      typeof run.path === "string" &&
      (STABLE_WORKFLOWS as readonly string[]).includes(run.path) &&
      typeof run.status === "string" && active.has(run.status)
    ) result.add(run.path);
  }
  return [...result];
}

export interface PublicFetchResult {
  status: number;
  body: Uint8Array;
}

export type PublicFetcher = (url: string) => Promise<PublicFetchResult>;

export async function approvedHttpsFetcher(
  url: string,
): Promise<PublicFetchResult> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.host !== "updates.floorp.app") {
    fail(
      "public verification URL must use the approved updates.floorp.app HTTPS origin",
    );
  }
  const response = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: { "user-agent": "floorp-daylight-update-verifier/1.0" },
  });
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.length >= 1_000_000) {
    fail("public update endpoint exceeded the XML size bound");
  }
  return { status: response.status, body: buffer };
}

export interface VerifyPublicInput {
  expected: Readonly<Record<string, Uint8Array>>;
  tag: string;
  baseUrl?: string;
  attempts?: number;
  delayMs?: number;
  fetcher?: PublicFetcher;
  sleeper?: (ms: number) => Promise<void>;
}

export async function verifyPublicEndpoints(
  input: VerifyPublicInput,
): Promise<{ hashes: Record<string, string> }> {
  const attempts = input.attempts ?? 48;
  const delayMs = input.delayMs ?? 5_000;
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 120) {
    fail("public verification attempts must be bounded");
  }
  const fetcher = input.fetcher ?? approvedHttpsFetcher;
  const sleeper = input.sleeper ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const baseUrl = input.baseUrl ?? PUBLIC_BASE;
  if (!baseUrl.startsWith("https://updates.floorp.app/")) {
    fail("public verification base URL is not approved");
  }
  const endpoints = [...DAYLIGHT_ENDPOINTS, UNSUPPORTED_ENDPOINT].sort();
  for (const endpoint of endpoints) {
    if (!(input.expected[endpoint] instanceof Uint8Array)) {
      fail(`missing expected public bytes for ${endpoint}`);
    }
  }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let matched = true;
    const hashes: Record<string, string> = {};
    for (const endpoint of endpoints) {
      const url = `${baseUrl}${endpoint}?force=1&release=${
        encodeURIComponent(input.tag)
      }&attempt=${attempt}`;
      try {
        const response = await fetcher(url);
        if (
          response.status !== 200 ||
          !bytesEqual(response.body, input.expected[endpoint])
        ) {
          matched = false;
        } else {
          hashes[endpoint] = sha256(response.body);
        }
      } catch {
        matched = false;
      }
    }
    if (matched) return { hashes };
    if (attempt !== attempts) await sleeper(delayMs);
  }
  fail(
    "public Daylight updater endpoints did not converge within the bounded retry limit",
  );
}

export interface TriggerInput {
  repositoryId: string;
  eventName: string;
  ref: string;
  runAttempt: number;
}

export function daylightTriggerAllowed(input: TriggerInput): boolean {
  return input.repositoryId === UPDATES_REPOSITORY_ID &&
    (input.eventName === "schedule" ||
      input.eventName === "workflow_dispatch") &&
    input.ref === "refs/heads/main" && input.runAttempt === 1;
}

export function nativeQualificationApproved(value: string): boolean {
  return value === REQUIRED_NATIVE_QUALIFICATION;
}

export interface GitHubReader {
  json(path: string): Promise<unknown>;
  bytes(path: string): Promise<Uint8Array>;
  stream?(path: string): Promise<Response>;
}

async function limitedBody(
  response: Response,
  maximum: number,
  label: string,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maximum) {
    fail(`${label} exceeded the response size bound`);
  }
  if (!response.body) fail(`${label} had no response body`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > maximum) {
      await reader.cancel();
      fail(`${label} exceeded the response size bound`);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return body;
}

const ASSET_DOWNLOAD_HOSTS = new Set([
  "api.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);

const ASSET_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function cancelResponse(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

function approvedAssetRedirect(
  location: string | null,
  base: string | URL,
): URL {
  if (location) {
    try {
      const target = new URL(location, base);
      if (
        target.protocol === "https:" &&
        ASSET_DOWNLOAD_HOSTS.has(target.hostname) &&
        target.username === "" && target.password === "" &&
        (target.port === "" || target.port === "443")
      ) {
        return target;
      }
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }
  }
  fail("immutable MAR asset redirect target was not approved");
}

export function createGitHubReader(repo: string, token = ""): GitHubReader {
  async function requestOnce(
    path: string,
    octet: boolean,
    authenticated: boolean,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "accept": octet
        ? "application/octet-stream"
        : "application/vnd.github+json",
      "user-agent": "floorp-daylight-update-importer/1.0",
      "x-github-api-version": "2026-03-10",
    };
    if (authenticated) headers.authorization = `Bearer ${token}`;
    return await fetch(
      `https://api.github.com/repos/${repo}/${path}`,
      {
        headers,
        signal: AbortSignal.timeout(30_000),
      },
    );
  }

  async function streamOnce(
    path: string,
    authenticated: boolean,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      "accept": "application/octet-stream",
      "user-agent": "floorp-daylight-update-importer/1.0",
      "x-github-api-version": "2026-03-10",
    };
    if (authenticated) headers.authorization = `Bearer ${token}`;
    return await fetch(
      `https://api.github.com/repos/${repo}/${path}`,
      {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(300_000),
      },
    );
  }

  async function requestStream(path: string): Promise<Response> {
    const apiUrl = `https://api.github.com/repos/${repo}/${path}`;
    let response = await streamOnce(path, token !== "");
    if (
      response.status !== 200 && token &&
      [401, 403, 404].includes(response.status)
    ) {
      await cancelResponse(response);
      response = await streamOnce(path, false);
    }
    let current: string | URL = apiUrl;
    for (let redirects = 0; ASSET_REDIRECT_STATUSES.has(response.status);) {
      if (redirects >= 3) {
        await cancelResponse(response);
        fail("immutable MAR asset download exceeded the redirect bound");
      }
      redirects += 1;
      const location = response.headers.get("location");
      await cancelResponse(response);
      const target = approvedAssetRedirect(location, current);
      current = target;
      response = await fetch(target, {
        headers: {
          "accept": "application/octet-stream",
          "user-agent": "floorp-daylight-update-importer/1.0",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(300_000),
      });
    }
    if (response.status !== 200) {
      const status = response.status;
      await cancelResponse(response);
      fail(`immutable MAR asset download returned HTTP ${status}`);
    }
    return response;
  }

  async function request(path: string, octet: boolean): Promise<Uint8Array> {
    // The producer evidence endpoints are public. Prefer the short-lived token
    // for its higher rate limit, but retry anonymously because repository-scoped
    // installation tokens are not authoritative for another repository.
    let response = await requestOnce(path, octet, token !== "");
    if (
      response.status !== 200 && token &&
      [401, 403, 404].includes(response.status)
    ) {
      response = await requestOnce(path, octet, false);
    }
    if (response.status !== 200) {
      fail(`GitHub API ${path} returned HTTP ${response.status}`);
    }
    return limitedBody(
      response,
      octet ? MAX_FEED_BYTES : 8 * 1024 * 1024,
      `GitHub API ${path}`,
    );
  }
  return {
    async json(path) {
      const body = await request(path, false);
      try {
        return JSON.parse(decoder.decode(body));
      } catch {
        fail(`GitHub API ${path} returned malformed JSON`);
      }
    },
    bytes(path) {
      return request(path, true);
    },
    stream(path) {
      return requestStream(path);
    },
  };
}

function compareStatus(value: unknown): string {
  const row = record(value, "GitHub comparison");
  return stringValue(row.status, "GitHub comparison status");
}

function assertDetailedReleaseMatchesSelected(
  selected: ReleaseSummary,
  detailed: ReleaseSummary,
): void {
  if (
    detailed.id !== selected.id ||
    detailed.tag_name !== selected.tag_name ||
    detailed.target_commitish !== selected.target_commitish ||
    detailed.published_at !== selected.published_at
  ) {
    fail(
      "detailed Daylight release does not match the selected immutable row",
    );
  }
}

function branchSummary(value: unknown): { protected: boolean; sha: string } {
  const row = record(value, "Floorp main branch");
  const commit = record(row.commit, "Floorp main commit");
  return {
    protected: row.protected === true,
    sha: stringValue(commit.sha, "Floorp main SHA"),
  };
}

async function proofsForRelease(
  api: GitHubReader,
  releaseId: number,
): Promise<Array<{ artifact: unknown; run: unknown }>> {
  const name = encodeURIComponent(`daylight-feed-proof-v1-${releaseId}.json`);
  const page = record(
    await api.json(`actions/artifacts?name=${name}&per_page=100`),
    "Daylight proof artifact inventory",
  );
  if (
    !Array.isArray(page.artifacts) ||
    page.total_count !== page.artifacts.length || page.artifacts.length > 100
  ) {
    fail("incomplete raw Daylight feed proof artifact inventory");
  }
  const expectedName = `daylight-feed-proof-v1-${releaseId}.json`;
  const listed = page.artifacts.map((value) =>
    record(value, "Daylight proof artifact")
  );
  for (const item of listed) {
    if (typeof item.expired !== "boolean" || item.name !== expectedName) {
      fail("malformed raw Daylight feed proof artifact inventory");
    }
  }
  const active = listed.filter((item) => item.expired === false);
  if (!active.length) return [];
  if (active.length !== 1) fail("ambiguous raw Daylight feed proof artifacts");
  const proofs = [];
  for (const item of active) {
    const artifact = await api.json(
      `actions/artifacts/${positiveInteger(item.id, "proof artifact id")}`,
    );
    const detail = record(artifact, "Daylight proof artifact");
    if (
      detail.id !== item.id || detail.name !== item.name ||
      detail.digest !== item.digest
    ) {
      fail(
        "Daylight proof artifact metadata changed between inventory and detail reads",
      );
    }
    const workflowRun = record(
      detail.workflow_run,
      "Daylight proof artifact workflow_run",
    );
    const run = await api.json(
      `actions/runs/${
        positiveInteger(workflowRun.id, "proof workflow run id")
      }`,
    );
    proofs.push({ artifact, run });
  }
  return proofs;
}

export type DiscoveryResult =
  | { kind: "none" }
  | { kind: "legacy"; release: ReleaseSummary }
  | { kind: "unproven"; release: ReleaseSummary }
  | {
    kind: "offer";
    candidate: VerifiedCandidate;
    artifact: unknown;
    run: unknown;
  };

export async function discoverDaylightOffer(
  api: GitHubReader,
  now = new Date(),
): Promise<DiscoveryResult> {
  const latest = record(
    await api.json("releases/latest"),
    "latest Floorp release",
  );
  const latestId = positiveInteger(latest.id, "latest Floorp release id");
  const rows: unknown[] = [];
  for (let pageNumber = 1; pageNumber <= 10; pageNumber += 1) {
    const page = await api.json(`releases?per_page=100&page=${pageNumber}`);
    if (!Array.isArray(page)) fail("Floorp release history page is malformed");
    rows.push(...page);
    if (page.length < 100) break;
    if (pageNumber === 10) {
      fail("Floorp release history exceeds the bounded scan");
    }
  }
  const selected = selectNewestDaylightRelease(rows, latestId);
  if (!selected) return { kind: "none" };
  const release = await api.json(`releases/${selected.id}`);
  const detailedRelease = readRelease(release);
  assertDetailedReleaseMatchesSelected(selected, detailedRelease);
  const inventory = classifyReleaseAssets(detailedRelease);
  if (inventory.kind === "legacy") {
    return { kind: "legacy", release: detailedRelease };
  }
  const feedBytes = await api.bytes(
    `releases/assets/${inventory.feedAsset.id}`,
  );
  const proofs = await proofsForRelease(api, selected.id);
  if (!proofs.length) return { kind: "unproven", release: detailedRelease };
  const branch = branchSummary(await api.json("branches/main"));
  const releaseCompareStatus = compareStatus(
    await api.json(
      `compare/${detailedRelease.target_commitish}...${branch.sha}`,
    ),
  );
  let candidate: VerifiedCandidate | null = null;
  for (const proof of proofs) {
    const runRow = record(proof.run, "Daylight proof workflow run");
    const runSha = stringValue(runRow.head_sha, "Daylight proof run head SHA");
    const runCompareStatus = compareStatus(
      await api.json(`compare/${runSha}...${branch.sha}`),
    );
    candidate = validateCandidateBundle({
      release: detailedRelease,
      latestReleaseId: latestId,
      feedBytes,
      artifact: proof.artifact,
      run: proof.run,
      branch,
      releaseCompareStatus,
      runCompareStatus,
      now,
    });
  }
  if (!candidate) fail("no verified raw Daylight feed proof artifact");
  return {
    kind: "offer",
    candidate,
    artifact: proofs[0].artifact,
    run: proofs[0].run,
  };
}

async function readEndpointMap(
  root: string,
): Promise<Record<string, Uint8Array>> {
  const files: Record<string, Uint8Array> = {};
  for (const endpoint of [...DAYLIGHT_ENDPOINTS, UNSUPPORTED_ENDPOINT]) {
    try {
      files[endpoint] = await Deno.readFile(`${root}/${endpoint}`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return files;
}

async function activeStableWorkflows(api: GitHubReader): Promise<string[]> {
  const active: string[] = [];
  for (
    const status of ["queued", "in_progress", "requested", "waiting", "pending"]
  ) {
    const page = record(
      await api.json(`actions/runs?status=${status}&per_page=100`),
      "Floorp-Updates run inventory",
    );
    if (
      !Array.isArray(page.workflow_runs) ||
      page.total_count !== page.workflow_runs.length
    ) {
      fail("incomplete Floorp-Updates workflow run inventory");
    }
    active.push(...busyStableRuns(page.workflow_runs));
  }
  return [...new Set(active)];
}

async function emitOutputs(
  values: Record<string, string | boolean>,
): Promise<void> {
  const path = Deno.env.get("GITHUB_OUTPUT");
  if (!path) return;
  const lines = Object.entries(values).map(([key, value]) =>
    `${key}=${String(value)}\n`
  ).join("");
  await Deno.writeTextFile(path, lines, { append: true });
}

function triggerFromEnvironment(
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): TriggerInput {
  return {
    repositoryId: env("GITHUB_REPOSITORY_ID") ?? "",
    eventName: env("GITHUB_EVENT_NAME") ?? "",
    ref: env("GITHUB_REF") ?? "",
    runAttempt: Number(env("GITHUB_RUN_ATTEMPT") ?? "0"),
  };
}

export interface ImportDependencies {
  env?: (name: string) => string | undefined;
  producer?: GitHubReader;
  updates?: GitHubReader;
  now?: Date;
  publicFetcher?: PublicFetcher;
  publicSleeper?: (ms: number) => Promise<void>;
}

export interface ImportResult {
  status: string;
  offer: boolean;
  tag: string;
  updated: boolean;
  deploy_needed: boolean;
  deployment_sha: string;
  reason: string;
}

export async function importDaylight(
  root: string,
  dependencies: ImportDependencies = {},
): Promise<ImportResult> {
  const env = dependencies.env ?? ((name: string) => Deno.env.get(name));
  if (!daylightTriggerAllowed(triggerFromEnvironment(env))) {
    fail(
      "Daylight import is limited to main schedule or workflow_dispatch wake-ups in Floorp-Updates",
    );
  }
  if (
    !nativeQualificationApproved(
      env("DAYLIGHT_UPDATE_NATIVE_QUALIFICATION") ?? "",
    )
  ) {
    const currentSha = (await git(root, ["rev-parse", "HEAD"])).stdout;
    return {
      status: "qualification-hold",
      offer: false,
      tag: "",
      updated: false,
      deploy_needed: false,
      deployment_sha: currentSha,
      reason:
        "native positive version-to-version and cross-channel negative qualification has not enabled Daylight update publication",
    };
  }
  const token = env("GITHUB_TOKEN") ?? "";
  const producer = dependencies.producer ??
    createGitHubReader("Floorp-Projects/Floorp", token);
  const updates = dependencies.updates ??
    createGitHubReader("Floorp-Projects/Floorp-Updates", token);
  const stable = await activeStableWorkflows(updates);
  const currentSha = (await git(root, ["rev-parse", "HEAD"])).stdout;
  const remote =
    (await git(root, ["ls-remote", "--exit-code", "origin", "refs/heads/main"]))
      .stdout.split(/\s+/u)[0];
  if (remote !== currentSha) {
    fail("checked-out main is stale before Daylight import");
  }
  if (stable.length) {
    return {
      status: "stable-priority",
      offer: false,
      tag: "",
      updated: false,
      deploy_needed: false,
      deployment_sha: currentSha,
      reason: `Stable writer active: ${stable.sort().join(",")}`,
    };
  }

  const discovery = await discoverDaylightOffer(producer, dependencies.now);
  if (discovery.kind !== "offer") {
    return {
      status: discovery.kind === "legacy"
        ? "legacy-noop"
        : discovery.kind === "unproven"
        ? "proof-unavailable"
        : "no-current-offer",
      offer: false,
      tag: "",
      updated: false,
      deploy_needed: false,
      deployment_sha: currentSha,
      reason: discovery.kind === "legacy"
        ? "newest Daylight prerelease is the legacy six-asset shape; no backfill"
        : discovery.kind === "unproven"
        ? "no active raw Daylight feed proof artifact; waiting for producer proof recovery"
        : "no current immutable non-Latest Daylight offer",
    };
  }

  const files = await readEndpointMap(root);
  const writes = planEndpointWrites(discovery.candidate.feed, files);
  if (writes.length && !discovery.candidate.withinRecoveryWindow) {
    return {
      status: "recovery-window-expired",
      offer: true,
      tag: discovery.candidate.tag,
      updated: false,
      deploy_needed: false,
      deployment_sha: currentSha,
      reason:
        "first import is outside the 24 hour recovery window; refusing backfill",
    };
  }
  let updated = false;
  let deploymentSha = currentSha;
  let marVerified = false;
  if (writes.length) {
    const stableBeforeVerification = await activeStableWorkflows(updates);
    if (stableBeforeVerification.length) {
      return {
        status: "stable-priority",
        offer: true,
        tag: discovery.candidate.tag,
        updated: false,
        deploy_needed: false,
        deployment_sha: currentSha,
        reason: `Stable writer became active before the Daylight write: ${
          stableBeforeVerification.sort().join(",")
        }`,
      };
    }
    await verifyCandidateMarAssets(discovery.candidate, producer);
    marVerified = true;
    const stableNow = await activeStableWorkflows(updates);
    if (stableNow.length) {
      return {
        status: "stable-priority",
        offer: true,
        tag: discovery.candidate.tag,
        updated: false,
        deploy_needed: false,
        deployment_sha: currentSha,
        reason: `Stable writer became active before the Daylight write: ${
          stableNow.sort().join(",")
        }`,
      };
    }
    await applyEndpointWrites(root, writes);
    const published = await commitAndPush(
      root,
      `Update Daylight update feeds (${discovery.candidate.tag})`,
      writes.map((write) => write.path),
      5,
    );
    updated = published.status === "updated";
    deploymentSha = published.commit;
  }
  const expected = await readEndpointMap(root);
  let publicCurrent = false;
  try {
    await verifyPublicEndpoints({
      expected,
      tag: discovery.candidate.tag,
      attempts: 2,
      delayMs: 1_000,
      ...(dependencies.publicFetcher
        ? { fetcher: dependencies.publicFetcher }
        : {}),
      ...(dependencies.publicSleeper
        ? { sleeper: dependencies.publicSleeper }
        : {}),
    });
    publicCurrent = true;
  } catch (error) {
    if (
      !(error instanceof ValidationError) ||
      !error.message.includes("did not converge")
    ) throw error;
  }
  if (!updated && !publicCurrent) {
    const stableBeforeRecovery = await activeStableWorkflows(updates);
    if (stableBeforeRecovery.length) {
      return {
        status: "stable-priority",
        offer: true,
        tag: discovery.candidate.tag,
        updated: false,
        deploy_needed: false,
        deployment_sha: currentSha,
        reason: `Stable writer became active before stale Daylight recovery: ${
          stableBeforeRecovery.sort().join(",")
        }`,
      };
    }
    if (!marVerified) {
      await verifyCandidateMarAssets(discovery.candidate, producer);
      marVerified = true;
    }
    const stableAfterRecovery = await activeStableWorkflows(updates);
    if (stableAfterRecovery.length) {
      return {
        status: "stable-priority",
        offer: true,
        tag: discovery.candidate.tag,
        updated: false,
        deploy_needed: false,
        deployment_sha: currentSha,
        reason: `Stable writer became active before stale Daylight recovery: ${
          stableAfterRecovery.sort().join(",")
        }`,
      };
    }
  }
  const deployNeeded = updated || !publicCurrent;
  return {
    status: updated ? "updated" : "noop",
    offer: true,
    tag: discovery.candidate.tag,
    updated,
    deploy_needed: deployNeeded,
    deployment_sha: deploymentSha,
    reason: deployNeeded
      ? updated
        ? "imported bytes require a same-workflow Pages deployment"
        : "public bytes are stale; recovery deployment required"
      : "public bytes already match the verified offer",
  };
}

async function verifyCommand(root: string): Promise<void> {
  const tagIndex = Deno.args.indexOf("--tag");
  const tag = tagIndex >= 0 ? Deno.args[tagIndex + 1] : "";
  if (!TAG_PATTERN.test(tag)) {
    fail("verify-public requires a valid --tag v<daylight-version>");
  }
  const attemptsIndex = Deno.args.indexOf("--attempts");
  const attempts = attemptsIndex >= 0
    ? Number(Deno.args[attemptsIndex + 1])
    : 48;
  const expected = await readEndpointMap(root);
  const result = await verifyPublicEndpoints({ expected, tag, attempts });
  console.log(
    JSON.stringify({ status: "verified", hashes: result.hashes }, null, 2),
  );
}

if (import.meta.main) {
  const command = Deno.args[0];
  try {
    if (command === "import") {
      const result = await importDaylight(Deno.cwd());
      await emitOutputs({
        status: result.status,
        offer: result.offer,
        tag: result.tag,
        updated: result.updated,
        deploy_needed: result.deploy_needed,
        deployment_sha: result.deployment_sha,
      });
      console.log(JSON.stringify(result, null, 2));
    } else if (command === "verify-public") {
      await verifyCommand(Deno.cwd());
    } else {
      fail("usage: daylight-feed-import.ts <import|verify-public>");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exit(1);
  }
}

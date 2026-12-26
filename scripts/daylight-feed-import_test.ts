import {
  applyEndpointWrites,
  busyStableRuns,
  canonicalJson,
  classifyReleaseAssets,
  commitAndPush,
  createGitHubReader,
  DAYLIGHT_ENDPOINTS,
  daylightTriggerAllowed,
  discoverDaylightOffer,
  EMPTY_OFFER_XML,
  type GitHubReader,
  importDaylight,
  MAX_MAR_ASSET_BYTES,
  nativeQualificationApproved,
  planEndpointWrites,
  porcelainZPaths,
  PRODUCT_ASSETS,
  REQUIRED_NATIVE_QUALIFICATION,
  requiredMarAssets,
  selectNewestDaylightRelease,
  sha256,
  UNSUPPORTED_ENDPOINT,
  validateCandidateBundle,
  validateProofMetadata,
  validateReleaseFeed,
  verifyMarAssets,
  verifyPublicEndpoints,
} from "./daylight-feed-import.ts";

const encoder = new TextEncoder();

function assert(
  condition: unknown,
  message = "assertion failed",
): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEquals(
  actual: unknown,
  expected: unknown,
  message?: string,
): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      message ??
        `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

async function assertRejects(
  action: () => Promise<unknown> | unknown,
  expectedMessage: string,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    assert(
      message.includes(expectedMessage),
      `expected error containing ${JSON.stringify(expectedMessage)}, got ${
        JSON.stringify(message)
      }`,
    );
    return;
  }
  throw new Error(
    `expected rejection containing ${JSON.stringify(expectedMessage)}`,
  );
}

function bytes(text: string): Uint8Array {
  return encoder.encode(text);
}

interface TestNodeHash {
  update(data: Uint8Array): TestNodeHash;
  digest(encoding: "hex"): string;
}

const testNodeCrypto = globalThis.process.getBuiltinModule("node:crypto") as {
  createHash(algorithm: "sha512"): TestNodeHash;
};

function sha512(data: string | Uint8Array): string {
  const hash = testNodeCrypto.createHash("sha512");
  hash.update(typeof data === "string" ? bytes(data) : data);
  return hash.digest("hex");
}

const MACHINE_VERSION = "12.21.7-daylight.2";
const TAG = `v${MACHINE_VERSION}`;
const RELEASE_ID = 501234567;
const RUN_ID = 51999999999;
const RELEASE_COMMIT = "a".repeat(40);
const RUN_COMMIT = "b".repeat(40);
const MAIN_COMMIT = "c".repeat(40);
const BUILD_ID = "20261219060000";
const BUILD_ID_2 = "019b28d4-7b12-7000-8000-000000000042";
const GECKO = "162.0b1";
const DISPLAY = "Floorp Daylight Snapshot 2026-12-19";
const PUBLISHED_AT = "2026-12-19T06:05:10Z";

const MAR_BY_TARGET = {
  linux: "floorp-daylight-linux-full.mar",
  windows: "floorp-daylight-windows-full.mar",
  mac: "floorp-daylight-mac-full.mar",
} as const;

const PRODUCT_PAYLOADS: Record<string, Uint8Array> = {
  "floorp-daylight-linux-x86_64.tar.xz": bytes(
    "inert linux x86_64 product fixture\n",
  ),
  "floorp-daylight-macOS-universal.dmg": bytes(
    "inert macOS universal product fixture\n",
  ),
  "floorp-daylight-windows-x86_64.installer.exe": bytes(
    "inert windows x86_64 product fixture\n",
  ),
  "floorp-daylight-linux-full.mar": bytes(
    "inert linux full mar fixture bytes\n",
  ),
  "floorp-daylight-mac-full.mar": bytes(
    "inert mac universal full mar fixture bytes\n",
  ),
  "floorp-daylight-windows-full.mar": bytes(
    "inert windows full mar fixture bytes\n",
  ),
};

const PRODUCT_ASSET_IDS: Record<string, number> = {
  "floorp-daylight-linux-x86_64.tar.xz": 7101,
  "floorp-daylight-macOS-universal.dmg": 7102,
  "floorp-daylight-windows-x86_64.installer.exe": 7103,
  "floorp-daylight-linux-full.mar": 7201,
  "floorp-daylight-mac-full.mar": 7202,
  "floorp-daylight-windows-full.mar": 7203,
};

function productPayload(name: string): Uint8Array {
  return PRODUCT_PAYLOADS[name] ?? bytes(`inert ${name} fixture\n`);
}

function productDigest(name: string): string {
  return sha256(productPayload(name));
}

function endpointXml(
  target: keyof typeof MAR_BY_TARGET,
  version = MACHINE_VERSION,
  buildId = BUILD_ID,
  gecko = GECKO,
): string {
  const asset = MAR_BY_TARGET[target];
  const size = productPayload(asset).length;
  const hash = sha512(productPayload(asset));
  const url =
    `https://github.com/Floorp-Projects/Floorp/releases/download/v${version}/${asset}`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<updates>\n` +
    `  <update type="minor" displayVersion="${DISPLAY}" appVersion="${gecko}" platformVersion="${gecko}" buildID="${buildId}" appVersion2="${version}" buildID2="${BUILD_ID_2}" detailsURL="https://github.com/Floorp-Projects/Floorp/releases/tag/v${version}">\n` +
    `    <patch type="complete" URL="${url}" size="${size}" hashFunction="sha512" hashValue="${hash}"/>\n` +
    `  </update>\n` +
    `</updates>\n`;
}

function updateFeedFixture(
  version = MACHINE_VERSION,
  buildId = BUILD_ID,
  gecko = GECKO,
) {
  const endpoints = Object.fromEntries(
    [
      ["browser/daylight/Linux/x86_64/update.xml", "linux"],
      ["browser/daylight/WINNT/x86_64/update.xml", "windows"],
      ["browser/daylight/Darwin/x86_64/update.xml", "mac"],
      ["browser/daylight/Darwin/aarch64/update.xml", "mac"],
    ].map(([path, target]) => {
      const xml = endpointXml(
        target as keyof typeof MAR_BY_TARGET,
        version,
        buildId,
        gecko,
      );
      return [path, {
        target,
        asset: MAR_BY_TARGET[target as keyof typeof MAR_BY_TARGET],
        version,
        xml,
        sha256: sha256(bytes(xml)),
      }];
    }),
  );
  return {
    schema: "floorp-daylight-update-feed-v1",
    channel: "daylight",
    tag: `v${version}`,
    endpoints,
  };
}

function releaseFeedFixture(
  version = MACHINE_VERSION,
  buildId = BUILD_ID,
  gecko = GECKO,
) {
  return {
    schema: "floorp-daylight-release-feed-v1",
    release: RELEASE_ID,
    commit: RELEASE_COMMIT,
    files: Object.fromEntries(
      PRODUCT_ASSETS.map((
        name,
      ) => [name, [productPayload(name).length, productDigest(name)]]),
    ),
    update_feed: updateFeedFixture(version, buildId, gecko),
  };
}

function exactFeedBytes(
  version = MACHINE_VERSION,
  buildId = BUILD_ID,
  gecko = GECKO,
): Uint8Array {
  const canonical = canonicalJson(releaseFeedFixture(version, buildId, gecko));
  assert(!canonical.endsWith("\n"));
  return bytes(canonical);
}

function asset(
  name: string,
  size: number,
  digest = productDigest(name),
  id = PRODUCT_ASSET_IDS[name] ?? 7000 + name.length,
) {
  return {
    id,
    name,
    size,
    digest,
    state: "uploaded",
    url:
      `https://api.github.com/repos/Floorp-Projects/Floorp/releases/assets/${id}`,
    browser_download_url:
      `https://github.com/Floorp-Projects/Floorp/releases/download/${TAG}/${name}`,
  };
}

function releaseFixture(
  withFeed = true,
  overrides: Record<string, unknown> = {},
) {
  const tagName = typeof overrides.tag_name === "string"
    ? overrides.tag_name
    : TAG;
  const forTag = (assetRow: ReturnType<typeof asset>) => ({
    ...assetRow,
    browser_download_url:
      `https://github.com/Floorp-Projects/Floorp/releases/download/${tagName}/${assetRow.name}`,
  });
  const assets = PRODUCT_ASSETS.map((name) =>
    forTag(asset(name, productPayload(name).length))
  );
  if (withFeed) {
    const feedBytes = exactFeedBytes();
    assets.push(
      forTag(asset(
        "daylight-update-feed.json",
        feedBytes.length,
        sha256(feedBytes),
        7999,
      )),
    );
  }
  return {
    id: RELEASE_ID,
    tag_name: TAG,
    draft: false,
    prerelease: true,
    immutable: true,
    target_commitish: RELEASE_COMMIT,
    published_at: PUBLISHED_AT,
    assets,
    ...overrides,
  };
}

function proofFixture(feedBytes = exactFeedBytes()) {
  return {
    artifact: {
      id: 991199,
      name: `daylight-feed-proof-v1-${RELEASE_ID}.json`,
      size_in_bytes: feedBytes.length,
      digest: sha256(feedBytes),
      expired: false,
      created_at: "2026-12-19T06:20:00Z",
      updated_at: "2026-12-19T06:20:00Z",
      workflow_run: { id: RUN_ID, head_sha: RUN_COMMIT },
    },
    run: {
      id: RUN_ID,
      workflow_id: 461347241,
      path: ".github/workflows/daylight-deliver.yml",
      event: "schedule",
      head_branch: "main",
      head_sha: RUN_COMMIT,
      run_attempt: 1,
      status: "completed",
      conclusion: "success",
      created_at: "2026-12-19T05:55:00Z",
      updated_at: "2026-12-19T06:25:00Z",
      repository: { id: 437505831 },
      head_repository: { id: 437505831 },
    },
  };
}

function candidateInput() {
  const feedBytes = exactFeedBytes();
  const { artifact, run } = proofFixture(feedBytes);
  return {
    release: releaseFixture(),
    latestReleaseId: 485887789,
    feedBytes,
    artifact,
    run,
    branch: { protected: true, sha: MAIN_COMMIT },
    releaseCompareStatus: "ahead",
    runCompareStatus: "identical",
    now: new Date("2026-12-19T12:00:00Z"),
  };
}

function emptyFiles() {
  return Object.fromEntries(
    [...DAYLIGHT_ENDPOINTS, UNSUPPORTED_ENDPOINT].map((
      path,
    ) => [path, bytes(EMPTY_OFFER_XML)]),
  );
}

function plannedFiles(feed: ReturnType<typeof validateReleaseFeed>) {
  const files = emptyFiles();
  for (const write of planEndpointWrites(feed, files)) {
    files[write.path] = write.bytes;
  }
  return files;
}

function chunkedResponse(data: Uint8Array, chunkSize = 5): Response {
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, data.length);
      controller.enqueue(data.slice(offset, end));
      offset = end;
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-length": String(data.length) },
  });
}

function controlledProducer(options: {
  feedBytes?: Uint8Array;
  proof?: boolean;
  payloadOverrides?: Record<string, Uint8Array>;
  networkErrorFor?: string;
} = {}) {
  const feedBytes = options.feedBytes ?? exactFeedBytes();
  const release = releaseFixture();
  const { artifact, run } = proofFixture(feedBytes);
  const artifacts = options.proof === false ? [] : [artifact];
  const routes: Record<string, unknown> = {
    "releases/latest": { id: 999 },
    "releases?per_page=100&page=1": [release],
    [`releases/${RELEASE_ID}`]: release,
    [`actions/artifacts?name=daylight-feed-proof-v1-${RELEASE_ID}.json&per_page=100`]:
      { total_count: artifacts.length, artifacts },
    [`actions/artifacts/${artifact.id}`]: artifact,
    [`actions/runs/${RUN_ID}`]: run,
    "branches/main": { protected: true, commit: { sha: MAIN_COMMIT } },
    [`compare/${RELEASE_COMMIT}...${MAIN_COMMIT}`]: { status: "ahead" },
    [`compare/${RUN_COMMIT}...${MAIN_COMMIT}`]: { status: "identical" },
  };
  const streamCalls: string[] = [];
  const reader: GitHubReader = {
    json(path) {
      assert(path in routes, `unexpected metadata read ${path}`);
      const value = routes[path];
      assert(!(value instanceof Uint8Array));
      return Promise.resolve(value);
    },
    bytes(path) {
      assertEquals(path, "releases/assets/7999");
      return Promise.resolve(feedBytes);
    },
    stream(path) {
      streamCalls.push(path);
      const row = release.assets.find((assetRow) =>
        `releases/assets/${assetRow.id}` === path
      );
      assert(row, `unexpected asset stream ${path}`);
      if (options.networkErrorFor === row.name) {
        return Promise.reject(new Error("controlled network failure"));
      }
      const payload = options.payloadOverrides?.[row.name] ??
        productPayload(row.name);
      return Promise.resolve(chunkedResponse(payload, 3));
    },
  };
  return { reader, streamCalls, feedBytes, release };
}

function controlledUpdates(options: {
  active?: boolean;
  activateAfterQueries?: number;
} = {}) {
  let queries = 0;
  const activateAfter = options.activateAfterQueries ?? Infinity;
  const reader: GitHubReader = {
    json(path) {
      assert(path.startsWith("actions/runs?status="));
      queries += 1;
      const active = options.active === true || queries > activateAfter;
      const workflowRuns = active
        ? [{
          path: ".github/workflows/update-stable-updatexml-files-v2.yml",
          status: "in_progress",
        }]
        : [];
      return Promise.resolve({
        total_count: workflowRuns.length,
        workflow_runs: workflowRuns,
      });
    },
    bytes() {
      return Promise.reject(new Error("unexpected updates byte read"));
    },
  };
  return {
    reader,
    queryCount: () => queries,
  };
}

function controlledImportEnv(eventName: string) {
  const values: Record<string, string> = {
    GITHUB_REPOSITORY_ID: "576863343",
    GITHUB_EVENT_NAME: eventName,
    GITHUB_REF: "refs/heads/main",
    GITHUB_RUN_ATTEMPT: "1",
    DAYLIGHT_UPDATE_NATIVE_QUALIFICATION: REQUIRED_NATIVE_QUALIFICATION,
  };
  return (name: string) => values[name];
}

function controlledPublicFetcher(
  files: Record<string, Uint8Array>,
  stale = false,
) {
  const calls: string[] = [];
  const fetcher = (url: string) => {
    calls.push(url);
    if (stale) return Promise.resolve({ status: 200, body: bytes("stale") });
    const path = new URL(url).pathname.slice(1);
    assert(
      files[path] instanceof Uint8Array,
      `unexpected public fetch ${path}`,
    );
    return Promise.resolve({ status: 200, body: files[path] });
  };
  return { fetcher, calls };
}

async function makeImportRepo(files = emptyFiles()) {
  const tmp = await Deno.makeTempDir({ prefix: "daylight-controlled-import-" });
  try {
    await run(
      ["git", "init", "--bare", "--initial-branch=main", "remote.git"],
      tmp,
    );
    await run(["git", "clone", "remote.git", "seed"], tmp);
    const seed = `${tmp}/seed`;
    await git(seed, ["config", "user.name", "fixture"]);
    await git(seed, ["config", "user.email", "fixture@example.invalid"]);
    await writeEndpointMap(seed, files);
    await Deno.writeTextFile(`${seed}/README.md`, "base\n");
    await git(seed, ["add", "README.md", "browser"]);
    await git(seed, ["commit", "-m", "base"]);
    await git(seed, ["push", "origin", "HEAD:main"]);
    await run(["git", "clone", "remote.git", "work"], tmp);
    return { tmp, remote: `${tmp}/remote.git`, work: `${tmp}/work` };
  } catch (error) {
    await Deno.remove(tmp, { recursive: true });
    throw error;
  }
}

function importDependencies(
  eventName: string,
  producer: ReturnType<typeof controlledProducer>,
  updates: ReturnType<typeof controlledUpdates>,
  fetcher: (url: string) => Promise<{ status: number; body: Uint8Array }>,
) {
  return {
    env: controlledImportEnv(eventName),
    producer: producer.reader,
    updates: updates.reader,
    now: new Date("2026-12-19T12:00:00Z"),
    publicFetcher: fetcher,
    publicSleeper: () => Promise.resolve(),
  };
}

Deno.test("standard hash implementations use the standard test vectors", () => {
  assertEquals(
    sha256(""),
    "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  );
  assertEquals(
    sha256("abc"),
    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  assertEquals(
    sha512(""),
    "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e",
  );
  assertEquals(
    sha512("abc"),
    "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
  );
});

Deno.test("workflow files encode no-input wake-up, exact reusable deploy and named-secret-only forwarding", () => {
  const daylight = Deno.readTextFileSync(
    ".github/workflows/daylight-updates.yml",
  );
  const upload = Deno.readTextFileSync(".github/workflows/upload-cfp.yml");
  const verify = Deno.readTextFileSync(
    ".github/workflows/verify-daylight-updates.yml",
  );
  assert(daylight.includes("workflow_dispatch: {}"));
  assert(daylight.includes("- cron: '43 * * * *'"));
  assert(daylight.includes("github.repository_id == '576863343'"));
  assert(daylight.includes("github.ref == 'refs/heads/main'"));
  assert(!daylight.includes("github.ref_protected"));
  assert(!daylight.includes("GITHUB_REF_PROTECTED"));
  assertEquals(
    daylight.split("environment: daylight-update-import").length - 1,
    1,
  );
  assertEquals(daylight.split("ref: ${{ github.sha }}").length - 1, 2);
  assert(daylight.includes("--allow-write=.,${GITHUB_OUTPUT}"));
  assert(
    daylight.includes(
      "--allow-net=api.github.com,objects.githubusercontent.com,release-assets.githubusercontent.com,updates.floorp.app",
    ),
  );
  assertEquals(
    daylight.split("DAYLIGHT_UPDATE_NATIVE_QUALIFICATION").length - 1,
    3,
  );
  assert(
    daylight.includes(
      "DAYLIGHT_UPDATE_NATIVE_QUALIFICATION: ${{ vars.DAYLIGHT_UPDATE_NATIVE_QUALIFICATION }}",
    ),
  );
  assert(
    daylight.includes(
      "deno test --allow-read --allow-write --allow-run=git,deno scripts/daylight-feed-import_test.ts",
    ),
  );
  assert(
    verify.includes(
      "deno test --allow-read --allow-write --allow-run=git,deno scripts/daylight-feed-import_test.ts",
    ),
  );
  assertEquals(
    ["pull_request", "push"].map((trigger) =>
      new RegExp(
        `  ${trigger}:\\n(?:    branches: \\[main\\]\\n)?    paths:\\n(?:      - '[^']+'\\n)*      - 'scripts/testdata/daylight-update-feed\\.json'\\n`,
      ).test(verify)
    ),
    [true, true],
    "both pull_request and push path filters must include the update feed fixture",
  );
  assert(
    daylight.includes(
      "    permissions:\n      contents: read\n    uses: ./.github/workflows/upload-cfp.yml",
    ),
  );
  assert(
    daylight.includes(
      "deployment-sha: ${{ needs.import.outputs.deployment_sha }}",
    ),
  );
  assert(
    daylight.includes(
      "CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}",
    ),
  );
  assert(
    daylight.includes(
      "CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}",
    ),
  );
  assert(!daylight.includes("secrets: inherit"));
  assert(upload.includes("workflow_call:"));
  assert(upload.includes("daylight-updates.yml@refs/heads/main"));
  assert(upload.includes("github.event_name == 'push'"));
  assert(
    upload.includes("github.repository == 'Floorp-Projects/Floorp-Updates'"),
  );
  assert(upload.includes("CALLER_REF: ${{ github.workflow_ref }}"));
  assert(upload.includes('[[ "$CALLER_REF" == "$UPLOAD_REF" ]]'));
  assert(upload.includes('[[ "$CALLER_REF" == "$DAYLIGHT_REF" ]]'));
  assert(upload.includes("LATEST_MAIN_SHA"));
  assert(!upload.includes("job.workflow_ref"));
  assert(!upload.includes("job.workflow_sha"));
  assert(!upload.includes("job.workflow_file_path"));
  assert(!upload.includes("secrets: inherit"));
});

Deno.test("workflow_dispatch and schedule are equivalent wake-ups with identical strict guards", () => {
  const base = {
    repositoryId: "576863343",
    ref: "refs/heads/main",
    runAttempt: 1,
  };
  assertEquals(
    daylightTriggerAllowed({ ...base, eventName: "workflow_dispatch" }),
    true,
  );
  assertEquals(
    daylightTriggerAllowed({ ...base, eventName: "schedule" }),
    true,
  );
  for (
    const change of [
      { eventName: "push" },
      { repositoryId: "437505831" },
      { ref: "refs/heads/not-main" },
      { runAttempt: 2 },
    ]
  ) {
    assertEquals(
      daylightTriggerAllowed({
        ...base,
        eventName: "workflow_dispatch",
        ...change,
      }),
      false,
    );
    assertEquals(
      daylightTriggerAllowed({ ...base, eventName: "schedule", ...change }),
      false,
    );
  }
});

Deno.test("native qualification activation requires the explicit v1 approval token", () => {
  assertEquals(
    nativeQualificationApproved(REQUIRED_NATIVE_QUALIFICATION),
    true,
  );
  for (
    const value of [
      "",
      "approved",
      "positive-version-to-version-only",
      "positive-version-to-version-cross-channel-negative-v2",
    ]
  ) {
    assertEquals(nativeQualificationApproved(value), false);
  }
});

Deno.test("missing native qualification holds schedule and manual wake-ups before network discovery", async () => {
  for (const eventName of ["schedule", "workflow_dispatch"]) {
    const tmp = await Deno.makeTempDir({
      prefix: "daylight-qualification-hold-",
    });
    try {
      await run(["git", "init", "--initial-branch=main", "repo"], tmp);
      const repo = `${tmp}/repo`;
      await git(repo, ["config", "user.name", "fixture"]);
      await git(repo, ["config", "user.email", "fixture@example.invalid"]);
      await Deno.writeTextFile(`${repo}/README.md`, "base\n");
      await git(repo, ["add", "README.md"]);
      await git(repo, ["commit", "-m", "base"]);
      const head = await git(repo, ["rev-parse", "HEAD"]);
      const outputPath = `${tmp}/github-output`;
      const output = await new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "--no-config",
          "--allow-env=GITHUB_REPOSITORY_ID,GITHUB_EVENT_NAME,GITHUB_REF,GITHUB_RUN_ATTEMPT,GITHUB_OUTPUT,DAYLIGHT_UPDATE_NATIVE_QUALIFICATION",
          `--allow-read=.,${Deno.cwd()}/scripts/daylight-feed-import.ts`,
          `--allow-write=.,${outputPath}`,
          "--allow-run=git",
          `${Deno.cwd()}/scripts/daylight-feed-import.ts`,
          "import",
        ],
        cwd: repo,
        env: {
          GITHUB_REPOSITORY_ID: "576863343",
          GITHUB_EVENT_NAME: eventName,
          GITHUB_REF: "refs/heads/main",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_OUTPUT: outputPath,
          DAYLIGHT_UPDATE_NATIVE_QUALIFICATION: "",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(
        new TextDecoder().decode(output.stderr),
        "",
        `unexpected stderr for ${eventName}`,
      );
      assertEquals(output.code, 0, `expected hold success for ${eventName}`);
      const result = JSON.parse(new TextDecoder().decode(output.stdout));
      assertEquals(result.status, "qualification-hold");
      assertEquals(result.deploy_needed, false);
      assertEquals(result.updated, false);
      assertEquals(result.deployment_sha, head);
      const emitted = await Deno.readTextFile(outputPath);
      assert(emitted.includes("status=qualification-hold\n"));
      assert(emitted.includes("deploy_needed=false\n"));
    } finally {
      await Deno.remove(tmp, { recursive: true });
    }
  }
});

Deno.test("duplicate wake-ups for the same verified release are deduplicated to a no-op", () => {
  const feed = validateReleaseFeed(exactFeedBytes());
  const first = planEndpointWrites(feed, emptyFiles());
  assertEquals(first.length, DAYLIGHT_ENDPOINTS.length);
  const files = plannedFiles(feed);
  assertEquals(planEndpointWrites(feed, files), []);
  assertEquals(planEndpointWrites(feed, files), []);
});

Deno.test("exact handshake fixture is canonical, bounded and internally consistent", () => {
  const raw = exactFeedBytes();
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  assert(raw.length < 65536);
  assert(!text.includes("\n"));
  assert(text.startsWith('{"commit":'));
  const feed = validateReleaseFeed(raw);
  assertEquals(feed.schema, "floorp-daylight-release-feed-v1");
  assertEquals(feed.release, RELEASE_ID);
  assertEquals(feed.commit, RELEASE_COMMIT);
  assertEquals(Object.keys(feed.files).sort(), [...PRODUCT_ASSETS].sort());
  assertEquals(feed.update_feed.tag, TAG);
  assertEquals(
    Object.keys(feed.update_feed.endpoints).sort(),
    [...DAYLIGHT_ENDPOINTS].sort(),
  );
  const macA =
    feed.update_feed.endpoints["browser/daylight/Darwin/aarch64/update.xml"];
  const macX =
    feed.update_feed.endpoints["browser/daylight/Darwin/x86_64/update.xml"];
  assertEquals(macA.xml, macX.xml);
});

Deno.test("release feed rejects canonicalization, inventory, binding and XML tampering", async () => {
  const raw = exactFeedBytes();
  await assertRejects(
    () => validateReleaseFeed(new Uint8Array(65537)),
    "64 KiB",
  );
  await assertRejects(
    () => validateReleaseFeed(new Uint8Array([...raw, 10])),
    "canonical",
  );
  await assertRejects(() => validateReleaseFeed(bytes("not json")), "JSON");

  const good = releaseFeedFixture();
  const mutations: Array<[unknown, string]> = [
    [{ ...good, extra: true }, "top-level"],
    [{ ...good, schema: "floorp-daylight-release-feed-v2" }, "schema"],
    [{ ...good, commit: "A".repeat(40) }, "commit"],
    [{
      ...good,
      files: {
        ...good.files,
        "floorp-daylight-linux-full.mar": [
          1,
          productDigest("floorp-daylight-linux-full.mar"),
        ],
      },
    }, "size"],
    [{
      ...good,
      files: { ...good.files, unexpected: [1, productDigest("unexpected")] },
    }, "exactly"],
    [
      { ...good, update_feed: { ...good.update_feed, channel: "stable" } },
      "channel",
    ],
    [{
      ...good,
      update_feed: { ...good.update_feed, tag: "v12.21.7-daylight.3" },
    }, "tag"],
  ];
  for (const [candidate, message] of mutations) {
    await assertRejects(
      () => validateReleaseFeed(bytes(canonicalJson(candidate))),
      message,
    );
  }

  const parsed = structuredClone(good) as ReturnType<typeof releaseFeedFixture>;
  const windows =
    parsed.update_feed.endpoints["browser/daylight/WINNT/x86_64/update.xml"];
  windows.xml = `<!DOCTYPE updates>${windows.xml}`;
  await assertRejects(
    () => validateReleaseFeed(bytes(canonicalJson(parsed))),
    "hash mismatch",
  );

  for (const replace of ["<!DOCTYPE", "<!ENTITY", "\u0000"]) {
    const tampered = releaseFeedFixture();
    const entry = tampered.update_feed
      .endpoints["browser/daylight/WINNT/x86_64/update.xml"];
    entry.xml = entry.xml.replace(
      "<updates>",
      `<updates>${replace === "\u0000" ? replace : ""}`,
    );
    if (replace !== "\u0000") entry.xml = `${replace}[x]>${entry.xml}`;
    entry.sha256 = sha256(bytes(entry.xml));
    await assertRejects(
      () => validateReleaseFeed(bytes(canonicalJson(tampered))),
      "XML",
    );
  }

  const macSplit = releaseFeedFixture();
  macSplit.update_feed.endpoints["browser/daylight/Darwin/aarch64/update.xml"]
    .xml = endpointXml("mac", MACHINE_VERSION, "20261219060001");
  macSplit.update_feed.endpoints["browser/daylight/Darwin/aarch64/update.xml"]
    .sha256 = sha256(
      bytes(
        macSplit.update_feed
          .endpoints["browser/daylight/Darwin/aarch64/update.xml"].xml,
      ),
    );
  await assertRejects(
    () => validateReleaseFeed(bytes(canonicalJson(macSplit))),
    "macOS",
  );
  const inconsistentGecko = releaseFeedFixture();
  const inconsistent = inconsistentGecko.update_feed
    .endpoints["browser/daylight/WINNT/x86_64/update.xml"];
  inconsistent.xml = inconsistent.xml.replaceAll(GECKO, "162.0b2");
  inconsistent.sha256 = sha256(bytes(inconsistent.xml));
  await assertRejects(
    () => validateReleaseFeed(bytes(canonicalJson(inconsistentGecko))),
    "Gecko",
  );
});

Deno.test("newest release selection and exact asset inventory distinguish legacy no-op from malformed data", async () => {
  const current = releaseFixture(true, {
    published_at: "2026-12-19T06:05:10Z",
  });
  const older = releaseFixture(true, {
    id: RELEASE_ID - 1,
    tag_name: "v12.21.6-daylight.1",
    published_at: "2026-12-18T06:05:10Z",
  });
  assertEquals(
    selectNewestDaylightRelease([older, current], 999)!.id,
    current.id,
  );
  const unrelatedWithoutAssetDigests = {
    id: RELEASE_ID + 5,
    tag_name: "v12.22.0",
    draft: false,
    prerelease: false,
    immutable: true,
    target_commitish: MAIN_COMMIT,
    published_at: "2026-12-20T06:05:10Z",
    assets: [{ name: "legacy-installer.exe", size: 1, state: "uploaded" }],
  };
  assertEquals(
    selectNewestDaylightRelease(
      [unrelatedWithoutAssetDigests, older, current],
      999,
    )!.id,
    current.id,
  );
  const incompleteDraft = {
    ...current,
    id: RELEASE_ID + 6,
    draft: true,
    published_at: null,
    assets: [],
  };
  assertEquals(
    selectNewestDaylightRelease([incompleteDraft, current], 999)!.id,
    current.id,
  );
  assertEquals(selectNewestDaylightRelease([current], current.id), null);
  await assertRejects(
    () => selectNewestDaylightRelease([{ ...current, immutable: false }], 999),
    "immutable",
  );
  await assertRejects(
    () =>
      selectNewestDaylightRelease([
        {
          ...older,
          tag_name: "v12.21.8-daylight.1",
          published_at: "2026-12-18T06:05:10Z",
          assets: older.assets.map((assetRow) => ({
            ...assetRow,
            browser_download_url: assetRow.browser_download_url.replace(
              older.tag_name,
              "v12.21.8-daylight.1",
            ),
          })),
        },
        current,
      ], 999),
    "regressed",
  );

  const legacy = releaseFixture(false);
  assertEquals(classifyReleaseAssets(legacy).kind, "legacy");
  assertEquals(classifyReleaseAssets(current).kind, "offer");
  await assertRejects(
    () =>
      classifyReleaseAssets(
        releaseFixture(true, { assets: current.assets.slice(0, 3) }),
      ),
    "exactly",
  );
  await assertRejects(
    () =>
      classifyReleaseAssets(releaseFixture(true, {
        assets: [...current.assets, asset("extra.txt", 1, sha256("extra"), 1)],
      })),
    "exactly",
  );
});

Deno.test("raw proof metadata binds release asset bytes to one trusted successful scheduled producer run", async () => {
  const feedBytes = exactFeedBytes();
  const { artifact, run } = proofFixture(feedBytes);
  const input = {
    artifact,
    run,
    releaseId: RELEASE_ID,
    publishedAt: PUBLISHED_AT,
    feedSize: feedBytes.length,
    feedDigest: sha256(feedBytes),
  };
  validateProofMetadata(input);

  const cases: Array<[Record<string, unknown>, string]> = [
    [
      { artifact: { ...artifact, name: "daylight-feed-proof-v1-1.json" } },
      "name",
    ],
    [
      { artifact: { ...artifact, size_in_bytes: artifact.size_in_bytes + 1 } },
      "size",
    ],
    [{ artifact: { ...artifact, digest: sha256("wrong") } }, "digest"],
    [{ artifact: { ...artifact, expired: true } }, "expired"],
    [
      { artifact: { ...artifact, created_at: "2026-12-19T06:04:59Z" } },
      "created",
    ],
    [
      { artifact: { ...artifact, created_at: "2026-12-19T06:25:01Z" } },
      "created",
    ],
    [{ run: { ...run, event: "workflow_dispatch" } }, "schedule"],
    [{ run: { ...run, repository: { id: 1 } } }, "repository"],
    [{ run: { ...run, head_repository: { id: 1 } } }, "repository"],
    [{ run: { ...run, workflow_id: 1 } }, "workflow"],
    [{ run: { ...run, path: ".github/workflows/other.yml" } }, "workflow"],
    [{ run: { ...run, run_attempt: 2 } }, "attempt"],
    [{ run: { ...run, conclusion: "failure" } }, "successful"],
    [{ run: { ...run, head_sha: RELEASE_COMMIT } }, "head SHA"],
  ];
  for (const [patch, message] of cases) {
    await assertRejects(
      () => validateProofMetadata({ ...input, ...patch }),
      message,
    );
  }
});

Deno.test("candidate bundle binds release identity, current protected main and commit ancestry", async () => {
  const input = candidateInput();
  const candidate = validateCandidateBundle(input);
  assertEquals(candidate.feed.release, RELEASE_ID);
  assertEquals(candidate.tag, TAG);
  assertEquals(candidate.withinRecoveryWindow, true);

  await assertRejects(
    () =>
      validateCandidateBundle({
        ...input,
        branch: { protected: false, sha: MAIN_COMMIT },
      }),
    "protected",
  );
  await assertRejects(
    () =>
      validateCandidateBundle({ ...input, releaseCompareStatus: "diverged" }),
    "ancestor",
  );
  await assertRejects(
    () => validateCandidateBundle({ ...input, runCompareStatus: "behind" }),
    "ancestor",
  );
  await assertRejects(
    () =>
      validateCandidateBundle({
        ...input,
        release: { ...input.release, target_commitish: RUN_COMMIT },
      }),
    "commit",
  );
  const wrongFeedAsset = structuredClone(input.release) as ReturnType<
    typeof releaseFixture
  >;
  wrongFeedAsset.assets.at(-1)!.digest = sha256("wrong");
  await assertRejects(
    () => validateCandidateBundle({ ...input, release: wrongFeedAsset }),
    "digest",
  );
  const expired = new Date("2026-12-20T06:05:11Z");
  assertEquals(
    validateCandidateBundle({ ...input, now: expired }).withinRecoveryWindow,
    false,
  );
});

Deno.test("discovery rejects ambiguous duplicate raw proofs even when otherwise trusted", async () => {
  const feedBytes = exactFeedBytes();
  const release = releaseFixture();
  const { artifact, run } = proofFixture(feedBytes);
  const secondArtifact = {
    ...artifact,
    id: artifact.id + 1,
    created_at: "2026-12-19T07:20:00Z",
    workflow_run: { id: RUN_ID + 1, head_sha: RUN_COMMIT },
  };
  const secondRun = {
    ...run,
    id: RUN_ID + 1,
    created_at: "2026-12-19T07:00:00Z",
    updated_at: "2026-12-19T07:25:00Z",
  };
  const routes: Record<string, unknown> = {
    "releases/latest": { id: 999 },
    "releases?per_page=100&page=1": [release],
    [`releases/${RELEASE_ID}`]: release,
    [`releases/assets/7999`]: feedBytes,
    [`actions/artifacts?name=daylight-feed-proof-v1-${RELEASE_ID}.json&per_page=100`]:
      {
        total_count: 2,
        artifacts: [artifact, secondArtifact],
      },
    [`actions/artifacts/${artifact.id}`]: artifact,
    [`actions/artifacts/${secondArtifact.id}`]: secondArtifact,
    [`actions/runs/${RUN_ID}`]: run,
    [`actions/runs/${RUN_ID + 1}`]: secondRun,
    "branches/main": { protected: true, commit: { sha: MAIN_COMMIT } },
    [`compare/${RELEASE_COMMIT}...${MAIN_COMMIT}`]: { status: "ahead" },
    [`compare/${RUN_COMMIT}...${MAIN_COMMIT}`]: { status: "identical" },
  };
  const reader: GitHubReader = {
    json(path) {
      assert(path in routes, `unexpected metadata read ${path}`);
      const value = routes[path];
      assert(!(value instanceof Uint8Array));
      return Promise.resolve(value);
    },
    bytes(path) {
      assert(path in routes, `unexpected byte read ${path}`);
      const value = routes[path];
      assert(value instanceof Uint8Array);
      return Promise.resolve(value);
    },
  };
  await assertRejects(
    () => discoverDaylightOffer(reader, new Date("2026-12-19T12:00:00Z")),
    "ambiguous",
  );
});

Deno.test("candidate validation rechecks detailed release publication state", async () => {
  for (
    const overrides of [
      { draft: true },
      { prerelease: false },
      { immutable: false },
    ]
  ) {
    const input = candidateInput();
    input.release = { ...input.release, ...overrides };
    await assertRejects(
      () => validateCandidateBundle(input),
      "detailed Daylight release must remain a published immutable prerelease",
    );
  }
});

Deno.test("discovery rejects detailed release metadata that differs from the selected row", async () => {
  for (
    const overrides of [
      { id: RELEASE_ID + 1 },
      { tag_name: "v12.21.7-daylight.3" },
      { target_commitish: "d".repeat(40) },
      { published_at: "2026-12-19T06:05:11Z" },
    ]
  ) {
    const listedRelease = releaseFixture();
    const detailedRelease = releaseFixture(true, overrides);
    const routes: Record<string, unknown> = {
      "releases/latest": { id: 999 },
      "releases?per_page=100&page=1": [listedRelease],
      [`releases/${RELEASE_ID}`]: detailedRelease,
    };
    const reader: GitHubReader = {
      json(path) {
        assert(path in routes, `unexpected metadata read ${path}`);
        return Promise.resolve(routes[path]);
      },
      bytes(path) {
        throw new Error(`unexpected byte read ${path}`);
      },
    };
    await assertRejects(
      () => discoverDaylightOffer(reader, new Date("2026-12-19T12:00:00Z")),
      "detailed Daylight release does not match the selected immutable row",
    );
  }
});

Deno.test("discovery treats missing or expired proof artifacts as an unproven no-op", async () => {
  const feedBytes = exactFeedBytes();
  const release = releaseFixture();
  const { artifact } = proofFixture(feedBytes);

  async function discoverWithArtifacts(
    artifacts: unknown[],
    total = artifacts.length,
  ) {
    const routes: Record<string, unknown> = {
      "releases/latest": { id: 999 },
      "releases?per_page=100&page=1": [release],
      [`releases/${RELEASE_ID}`]: release,
      [`releases/assets/7999`]: feedBytes,
      [`actions/artifacts?name=daylight-feed-proof-v1-${RELEASE_ID}.json&per_page=100`]:
        { total_count: total, artifacts },
    };
    const reader: GitHubReader = {
      json(path) {
        assert(path in routes, `unexpected metadata read ${path}`);
        const value = routes[path];
        assert(!(value instanceof Uint8Array));
        return Promise.resolve(value);
      },
      bytes(path) {
        assert(path in routes, `unexpected byte read ${path}`);
        const value = routes[path];
        assert(value instanceof Uint8Array);
        return Promise.resolve(value);
      },
    };
    return await discoverDaylightOffer(
      reader,
      new Date("2026-12-21T12:00:00Z"),
    );
  }

  assertEquals((await discoverWithArtifacts([])).kind, "unproven");
  assertEquals(
    (await discoverWithArtifacts([{ ...artifact, expired: true }])).kind,
    "unproven",
  );
});

Deno.test("discovery binds ancestry checks to the detailed immutable release and proof run commits", async () => {
  const feedBytes = exactFeedBytes();
  const detailedRelease = releaseFixture();
  const listedRelease = { ...detailedRelease };
  const { artifact, run } = proofFixture(feedBytes);
  const routes: Record<string, unknown> = {
    "releases/latest": { id: 999 },
    "releases?per_page=100&page=1": [listedRelease],
    [`releases/${RELEASE_ID}`]: detailedRelease,
    [`releases/assets/7999`]: feedBytes,
    [`actions/artifacts?name=daylight-feed-proof-v1-${RELEASE_ID}.json&per_page=100`]:
      { total_count: 1, artifacts: [artifact] },
    [`actions/artifacts/${artifact.id}`]: artifact,
    [`actions/runs/${RUN_ID}`]: run,
    "branches/main": { protected: true, commit: { sha: MAIN_COMMIT } },
    [`compare/${MAIN_COMMIT}...${MAIN_COMMIT}`]: { status: "identical" },
    [`compare/${RELEASE_COMMIT}...${MAIN_COMMIT}`]: { status: "diverged" },
    [`compare/${RUN_COMMIT}...${MAIN_COMMIT}`]: { status: "identical" },
  };
  const reader: GitHubReader = {
    json(path) {
      assert(path in routes, `unexpected metadata read ${path}`);
      const value = routes[path];
      assert(!(value instanceof Uint8Array));
      return Promise.resolve(value);
    },
    bytes(path) {
      assert(path in routes, `unexpected byte read ${path}`);
      const value = routes[path];
      assert(value instanceof Uint8Array);
      return Promise.resolve(value);
    },
  };
  await assertRejects(
    () => discoverDaylightOffer(reader, new Date("2026-12-19T12:00:00Z")),
    "ancestor",
  );
});

Deno.test("copied 4808-byte producer metadata fixture remains canonically valid", async () => {
  const raw = await Deno.readFile(
    "scripts/testdata/daylight-update-feed.json",
  );
  assertEquals(raw.length, 4808);
  const feed = validateReleaseFeed(raw);
  assertEquals(feed.update_feed.tag, "v12.21.6-daylight.2");
  assertEquals(Object.keys(feed.files).sort(), [...PRODUCT_ASSETS].sort());
  assertEquals(
    feed.update_feed.endpoints["browser/daylight/Darwin/x86_64/update.xml"].xml,
    feed.update_feed.endpoints["browser/daylight/Darwin/aarch64/update.xml"]
      .xml,
  );
});

Deno.test("MAR verification plan covers four routes through three unique immutable assets", () => {
  const candidate = validateCandidateBundle(candidateInput());
  const rows = requiredMarAssets(candidate);
  assertEquals(rows.length, 3);
  assertEquals(new Set(rows.map((row) => row.id)).size, 3);
  assertEquals(
    rows.map((row) => row.name).sort(),
    [
      "floorp-daylight-linux-full.mar",
      "floorp-daylight-mac-full.mar",
      "floorp-daylight-windows-full.mar",
    ].sort(),
  );
  const linux = rows.find((row) =>
    row.name === "floorp-daylight-linux-full.mar"
  );
  const windows = rows.find((row) =>
    row.name === "floorp-daylight-windows-full.mar"
  );
  const mac = rows.find((row) => row.name === "floorp-daylight-mac-full.mar");
  assert(linux && windows && mac);
  assertEquals(linux.id, 7201);
  assertEquals(windows.id, 7203);
  assertEquals(mac.id, 7202);
  assertEquals(linux.endpoints, ["browser/daylight/Linux/x86_64/update.xml"]);
  assertEquals(windows.endpoints, ["browser/daylight/WINNT/x86_64/update.xml"]);
  assertEquals(mac.endpoints, [
    "browser/daylight/Darwin/x86_64/update.xml",
    "browser/daylight/Darwin/aarch64/update.xml",
  ]);
  for (const row of rows) {
    const payload = productPayload(row.name);
    assertEquals(row.size, payload.length);
    assertEquals(row.sha256, sha256(payload));
    assertEquals(row.sha512, sha512(payload));
    assertEquals(
      row.url,
      `https://api.github.com/repos/Floorp-Projects/Floorp/releases/assets/${row.id}`,
    );
  }
});

Deno.test("MAR streaming verification accepts bounded chunked inert bytes once per asset", async () => {
  const rows = requiredMarAssets(validateCandidateBundle(candidateInput()));
  const calls: string[] = [];
  await verifyMarAssets(rows, (path) => {
    calls.push(path);
    const row = rows.find((item) => `releases/assets/${item.id}` === path);
    assert(row, `unexpected MAR stream ${path}`);
    return Promise.resolve(chunkedResponse(productPayload(row.name), 2));
  });
  assertEquals(
    calls.sort(),
    rows.map((row) => `releases/assets/${row.id}`).sort(),
  );
  assertEquals(calls.length, 3);
  assertEquals(
    calls.filter((path) => path === "releases/assets/7202").length,
    1,
  );
});

Deno.test("MAR streaming verification fails closed for partial oversized wrong or missing payloads", async () => {
  const rows = requiredMarAssets(validateCandidateBundle(candidateInput()));
  const linux = rows.find((row) =>
    row.name === "floorp-daylight-linux-full.mar"
  );
  assert(linux);
  const payload = productPayload(linux.name);
  const verifyPayload = (body: Uint8Array, row = linux) =>
    verifyMarAssets([row], () => Promise.resolve(chunkedResponse(body, 2)));

  await assertRejects(
    () => verifyPayload(payload.slice(0, payload.length - 1)),
    "size",
  );
  await assertRejects(
    () => verifyPayload(new Uint8Array([...payload, 0])),
    "size",
  );
  const wrong = new Uint8Array(payload);
  wrong[0] ^= 0xff;
  await assertRejects(() => verifyPayload(wrong), "SHA-256");
  await assertRejects(
    () => verifyPayload(payload, { ...linux, sha512: "0".repeat(128) }),
    "SHA-512",
  );
  await assertRejects(
    () =>
      verifyMarAssets(
        [linux],
        () => Promise.reject(new Error("controlled network failure")),
      ),
    "download failed",
  );

  const calls: string[] = [];
  await assertRejects(
    () =>
      verifyMarAssets(
        [{ ...linux, size: MAX_MAR_ASSET_BYTES + 1 }],
        (path) => {
          calls.push(path);
          return Promise.resolve(chunkedResponse(payload, 2));
        },
      ),
    "bound",
  );
  assertEquals(calls, []);

  let rejectedBodyCancelled = false;
  const rejectedBody = new ReadableStream<Uint8Array>({
    cancel() {
      rejectedBodyCancelled = true;
    },
  });
  await assertRejects(
    () =>
      verifyMarAssets(
        [linux],
        () =>
          Promise.resolve(
            new Response(rejectedBody, {
              status: 200,
              headers: { "content-length": String(payload.length + 1) },
            }),
          ),
      ),
    "bound",
  );
  assertEquals(rejectedBodyCancelled, true);
});

Deno.test("MAR asset redirects stay on approved hosts without forwarding authorization", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        headers: { ...(init?.headers as Record<string, string>) },
      });
      if (calls.length === 1) {
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: {
              location:
                "https://release-assets.githubusercontent.com/controlled-fixture/download",
            },
          }),
        );
      }
      return Promise.resolve(
        chunkedResponse(productPayload("floorp-daylight-linux-full.mar"), 3),
      );
    },
  });
  try {
    const reader = createGitHubReader(
      "Floorp-Projects/Floorp",
      "controlled-fake-token",
    );
    const response = await reader.stream!("releases/assets/7201");
    assertEquals(response.status, 200);
    await response.body?.cancel();
    assertEquals(calls.length, 2);
    assertEquals(
      calls[0].headers.authorization,
      "Bearer controlled-fake-token",
    );
    assertEquals(calls[1].headers.authorization, undefined);
    assertEquals(
      calls[1].url.startsWith("https://release-assets.githubusercontent.com/"),
      true,
    );
  } finally {
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      writable: true,
      value: originalFetch,
    });
  }

  const redirectedCalls: string[] = [];
  let redirectBodyCancelled = false;
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    writable: true,
    value: (input: string | URL | Request) => {
      redirectedCalls.push(String(input));
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          redirectBodyCancelled = true;
        },
      });
      return Promise.resolve(
        new Response(body, {
          status: 302,
          headers: { location: "https://untrusted.example.invalid/asset" },
        }),
      );
    },
  });
  try {
    const reader = createGitHubReader(
      "Floorp-Projects/Floorp",
      "controlled-fake-token",
    );
    await assertRejects(
      () => reader.stream!("releases/assets/7201"),
      "redirect target",
    );
    assertEquals(redirectedCalls.length, 1);
    assertEquals(redirectBodyCancelled, true);
  } finally {
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      writable: true,
      value: originalFetch,
    });
  }
});

Deno.test("release inventory rejects duplicate immutable asset ids", async () => {
  const input = candidateInput();
  input.release = {
    ...input.release,
    assets: input.release.assets.map((assetRow) => ({
      ...assetRow,
      id: 7201,
      url:
        "https://api.github.com/repos/Floorp-Projects/Floorp/releases/assets/7201",
    })),
  };
  await assertRejects(
    () => validateCandidateBundle(input),
    "duplicate release asset id",
  );
});

Deno.test("release inventory binds exact asset API and browser URLs to the validated release", async () => {
  for (
    const [field, value] of [
      [
        "url",
        "https://api.github.com/repos/Floorp-Projects/Floorp/releases/assets/1",
      ],
      [
        "browser_download_url",
        "https://github.com/Floorp-Projects/Floorp/releases/download/v12.21.7-daylight.2/floorp-daylight-mac-full.mar",
      ],
    ] as const
  ) {
    const input = candidateInput();
    input.release = {
      ...input.release,
      assets: input.release.assets.map((assetRow) =>
        assetRow.name === "floorp-daylight-linux-full.mar"
          ? { ...assetRow, [field]: value }
          : assetRow
      ),
    };
    await assertRejects(
      () => validateCandidateBundle(input),
      "asset URL",
    );
  }
});

Deno.test("approved importer verifies three MAR streams before dispatch or schedule writes exactly once", async () => {
  for (const eventName of ["workflow_dispatch", "schedule"]) {
    const repo = await makeImportRepo();
    try {
      const feed = validateReleaseFeed(exactFeedBytes());
      const desired = plannedFiles(feed);
      const producer = controlledProducer();
      const updates = controlledUpdates();
      const publicControl = controlledPublicFetcher(desired);
      const result = await importDaylight(
        repo.work,
        importDependencies(
          eventName,
          producer,
          updates,
          publicControl.fetcher,
        ),
      );
      assertEquals(result.status, "updated");
      assertEquals(result.updated, true);
      assertEquals(result.deploy_needed, true);
      assertEquals(producer.streamCalls.length, 3);
      assertEquals(new Set(producer.streamCalls).size, 3);
      assertEquals(
        producer.streamCalls.sort(),
        ["releases/assets/7201", "releases/assets/7202", "releases/assets/7203"]
          .sort(),
      );
      for (const endpoint of DAYLIGHT_ENDPOINTS) {
        assertEquals(
          await Deno.readFile(`${repo.work}/${endpoint}`),
          desired[endpoint],
        );
      }

      producer.streamCalls.length = 0;
      publicControl.calls.length = 0;
      const second = await importDaylight(
        repo.work,
        importDependencies(
          eventName,
          producer,
          updates,
          publicControl.fetcher,
        ),
      );
      assertEquals(second.status, "noop");
      assertEquals(second.updated, false);
      assertEquals(second.deploy_needed, false);
      assertEquals(producer.streamCalls, []);
    } finally {
      await Deno.remove(repo.tmp, { recursive: true });
    }
  }
});

Deno.test("MAR mismatch fails closed before a first write or deployment decision", async () => {
  const repo = await makeImportRepo();
  try {
    const feed = validateReleaseFeed(exactFeedBytes());
    const desired = plannedFiles(feed);
    const wrongLinux = new Uint8Array(
      productPayload("floorp-daylight-linux-full.mar"),
    );
    wrongLinux[0] ^= 0xff;
    const producer = controlledProducer({
      payloadOverrides: { "floorp-daylight-linux-full.mar": wrongLinux },
    });
    const updates = controlledUpdates();
    const publicControl = controlledPublicFetcher(desired);
    const before = await git(repo.work, ["rev-parse", "HEAD"]);
    await assertRejects(
      () =>
        importDaylight(
          repo.work,
          importDependencies(
            "workflow_dispatch",
            producer,
            updates,
            publicControl.fetcher,
          ),
        ),
      "SHA-256",
    );
    assert(producer.streamCalls.length > 0);
    assertEquals(
      new Set(producer.streamCalls).size,
      producer.streamCalls.length,
    );
    assertEquals(publicControl.calls, []);
    assertEquals(await git(repo.work, ["rev-parse", "HEAD"]), before);
    for (const endpoint of DAYLIGHT_ENDPOINTS) {
      assertEquals(
        await Deno.readFile(`${repo.work}/${endpoint}`),
        bytes(EMPTY_OFFER_XML),
      );
    }
  } finally {
    await Deno.remove(repo.tmp, { recursive: true });
  }
});

Deno.test("MAR verification precedes stale public recovery but is skipped after convergence", async () => {
  const feed = validateReleaseFeed(exactFeedBytes());
  const desired = plannedFiles(feed);
  const repo = await makeImportRepo(desired);
  try {
    const producer = controlledProducer();
    const updates = controlledUpdates();
    const stalePublic = controlledPublicFetcher(desired, true);
    const stale = await importDaylight(
      repo.work,
      importDependencies(
        "schedule",
        producer,
        updates,
        stalePublic.fetcher,
      ),
    );
    assertEquals(stale.status, "noop");
    assertEquals(stale.updated, false);
    assertEquals(stale.deploy_needed, true);
    assertEquals(producer.streamCalls.length, 3);
    assertEquals(new Set(producer.streamCalls).size, 3);

    producer.streamCalls.length = 0;
    const currentPublic = controlledPublicFetcher(desired);
    const current = await importDaylight(
      repo.work,
      importDependencies(
        "schedule",
        producer,
        updates,
        currentPublic.fetcher,
      ),
    );
    assertEquals(current.status, "noop");
    assertEquals(current.deploy_needed, false);
    assertEquals(producer.streamCalls, []);
  } finally {
    await Deno.remove(repo.tmp, { recursive: true });
  }
});

Deno.test("MAR mismatch during stale public recovery prevents a redeployment decision", async () => {
  const feed = validateReleaseFeed(exactFeedBytes());
  const desired = plannedFiles(feed);
  const repo = await makeImportRepo(desired);
  try {
    const wrongMac = new Uint8Array(
      productPayload("floorp-daylight-mac-full.mar"),
    );
    wrongMac[0] ^= 0xff;
    const producer = controlledProducer({
      payloadOverrides: { "floorp-daylight-mac-full.mar": wrongMac },
    });
    const updates = controlledUpdates();
    const stalePublic = controlledPublicFetcher(desired, true);
    const before = await git(repo.work, ["rev-parse", "HEAD"]);
    await assertRejects(
      () =>
        importDaylight(
          repo.work,
          importDependencies(
            "schedule",
            producer,
            updates,
            stalePublic.fetcher,
          ),
        ),
      "SHA-256",
    );
    assert(producer.streamCalls.length > 0);
    assertEquals(await git(repo.work, ["rev-parse", "HEAD"]), before);
  } finally {
    await Deno.remove(repo.tmp, { recursive: true });
  }
});

Deno.test("MAR downloads are skipped for holds active Stable unproven offers and expired first activation", async () => {
  const repo = await makeImportRepo();
  try {
    const feed = validateReleaseFeed(exactFeedBytes());
    const desired = plannedFiles(feed);
    const publicControl = controlledPublicFetcher(desired);

    const heldProducer = controlledProducer();
    const heldUpdates = controlledUpdates();
    const approvedEnv = controlledImportEnv("schedule");
    const held = await importDaylight(repo.work, {
      ...importDependencies(
        "schedule",
        heldProducer,
        heldUpdates,
        publicControl.fetcher,
      ),
      env: (name: string) =>
        name === "DAYLIGHT_UPDATE_NATIVE_QUALIFICATION"
          ? undefined
          : approvedEnv(name),
    });
    assertEquals(held.status, "qualification-hold");
    assertEquals(heldProducer.streamCalls, []);

    const activeProducer = controlledProducer();
    const activeUpdates = controlledUpdates({ active: true });
    const stable = await importDaylight(
      repo.work,
      importDependencies(
        "schedule",
        activeProducer,
        activeUpdates,
        publicControl.fetcher,
      ),
    );
    assertEquals(stable.status, "stable-priority");
    assertEquals(activeProducer.streamCalls, []);

    const unprovenProducer = controlledProducer({ proof: false });
    const unprovenUpdates = controlledUpdates();
    const unproven = await importDaylight(
      repo.work,
      importDependencies(
        "schedule",
        unprovenProducer,
        unprovenUpdates,
        publicControl.fetcher,
      ),
    );
    assertEquals(unproven.status, "proof-unavailable");
    assertEquals(unprovenProducer.streamCalls, []);

    const expiredProducer = controlledProducer();
    const expiredUpdates = controlledUpdates();
    const expired = await importDaylight(repo.work, {
      ...importDependencies(
        "schedule",
        expiredProducer,
        expiredUpdates,
        publicControl.fetcher,
      ),
      now: new Date("2026-12-20T07:00:00Z"),
    });
    assertEquals(expired.status, "recovery-window-expired");
    assertEquals(expired.deploy_needed, false);
    assertEquals(expiredProducer.streamCalls, []);
  } finally {
    await Deno.remove(repo.tmp, { recursive: true });
  }
});

Deno.test("Stable activation around mutation prevents writes without unnecessary downloads", async () => {
  for (
    const [activateAfterQueries, expectedStreams] of [[5, 0], [10, 3]] as const
  ) {
    const repo = await makeImportRepo();
    try {
      const feed = validateReleaseFeed(exactFeedBytes());
      const desired = plannedFiles(feed);
      const producer = controlledProducer();
      const updates = controlledUpdates({ activateAfterQueries });
      const publicControl = controlledPublicFetcher(desired);
      const before = await git(repo.work, ["rev-parse", "HEAD"]);
      const result = await importDaylight(
        repo.work,
        importDependencies(
          "workflow_dispatch",
          producer,
          updates,
          publicControl.fetcher,
        ),
      );
      assertEquals(result.status, "stable-priority");
      assertEquals(result.updated, false);
      assertEquals(result.deploy_needed, false);
      assertEquals(producer.streamCalls.length, expectedStreams);
      assertEquals(publicControl.calls, []);
      assertEquals(await git(repo.work, ["rev-parse", "HEAD"]), before);
      for (const endpoint of DAYLIGHT_ENDPOINTS) {
        assertEquals(
          await Deno.readFile(`${repo.work}/${endpoint}`),
          bytes(EMPTY_OFFER_XML),
        );
      }
    } finally {
      await Deno.remove(repo.tmp, { recursive: true });
    }
  }
});

Deno.test("endpoint planning accepts the exact 51-byte empty feed, writes only four supported endpoints and is idempotent", () => {
  const feed = validateReleaseFeed(exactFeedBytes());
  const files = emptyFiles();
  assertEquals(bytes(EMPTY_OFFER_XML).length, 51);
  const writes = planEndpointWrites(feed, files);
  assertEquals(
    writes.map((write) => write.path).sort(),
    [...DAYLIGHT_ENDPOINTS].sort(),
  );
  assert(!writes.some((write) => write.path === UNSUPPORTED_ENDPOINT));
  for (const write of writes) files[write.path] = write.bytes;
  files["browser/stable/Linux/x86_64/update.xml"] = bytes("stable hold bytes");
  files["browser/11.23.0/Linux/x86_64/update.xml"] = bytes("legacy bytes");
  assertEquals(planEndpointWrites(feed, files), []);
  assertEquals(
    files["browser/stable/Linux/x86_64/update.xml"],
    bytes("stable hold bytes"),
  );
  assertEquals(
    files["browser/11.23.0/Linux/x86_64/update.xml"],
    bytes("legacy bytes"),
  );
});

Deno.test("endpoint planning rejects stale, conflicting, malformed and unsupported-channel mutation", async () => {
  const feed = validateReleaseFeed(exactFeedBytes());
  const older = validateReleaseFeed(exactFeedBytes("12.21.6-daylight.9"));
  const newer = validateReleaseFeed(exactFeedBytes("12.21.8-daylight.1"));
  const olderFiles = plannedFiles(older);
  assertEquals(
    planEndpointWrites(feed, olderFiles).length,
    DAYLIGHT_ENDPOINTS.length,
  );

  const staleFiles = plannedFiles(newer);
  await assertRejects(() => planEndpointWrites(feed, staleFiles), "Stale");

  const conflicting = validateReleaseFeed(
    exactFeedBytes(MACHINE_VERSION, "20261219060001"),
  );
  const conflictFiles = plannedFiles(conflicting);
  await assertRejects(
    () => planEndpointWrites(feed, conflictFiles),
    "conflicts",
  );

  const malformedFiles = plannedFiles(feed);
  malformedFiles["browser/daylight/WINNT/x86_64/update.xml"] = bytes(
    "<updates><update></updates>",
  );
  await assertRejects(
    () => planEndpointWrites(feed, malformedFiles),
    "malformed",
  );

  const unsupported = emptyFiles();
  unsupported[UNSUPPORTED_ENDPOINT] = bytes("not empty");
  await assertRejects(
    () => planEndpointWrites(feed, unsupported),
    "Linux aarch64",
  );

  const missingUnsupported = emptyFiles();
  delete missingUnsupported[UNSUPPORTED_ENDPOINT];
  await assertRejects(
    () => planEndpointWrites(feed, missingUnsupported),
    "Linux aarch64",
  );
});

Deno.test("endpoint planning accepts successive same-train and rollover offers exactly once", async () => {
  const first = validateReleaseFeed(exactFeedBytes("12.21.7-daylight.2"));
  const sameTrainNext = validateReleaseFeed(
    exactFeedBytes("12.21.8-daylight.1"),
  );
  const rollover = validateReleaseFeed(
    exactFeedBytes("12.22.0-daylight.1", BUILD_ID, "163.0b1"),
  );
  const files = plannedFiles(first);
  assertEquals(planEndpointWrites(first, files), []);

  for (const feed of [sameTrainNext, rollover]) {
    const writes = planEndpointWrites(feed, files);
    assertEquals(writes.length, DAYLIGHT_ENDPOINTS.length);
    for (const write of writes) files[write.path] = write.bytes;
    assertEquals(planEndpointWrites(feed, files), []);
  }
  await assertRejects(
    () => planEndpointWrites(sameTrainNext, files),
    "Stale",
  );
  const linux = new TextDecoder().decode(
    files["browser/daylight/Linux/x86_64/update.xml"],
  );
  assert(linux.includes('appVersion2="12.22.0-daylight.1"'));
  assert(linux.includes('appVersion="163.0b1"'));
  assert(linux.includes('platformVersion="163.0b1"'));
});

Deno.test("git porcelain parser preserves leading statuses and rejects unsafe entries", async () => {
  assertEquals(
    porcelainZPaths(
      " M browser/daylight/Linux/x86_64/update.xml\0?? browser/daylight/WINNT/x86_64/update.xml\0",
    ),
    [
      "browser/daylight/Linux/x86_64/update.xml",
      "browser/daylight/WINNT/x86_64/update.xml",
    ],
  );
  await assertRejects(
    () => porcelainZPaths("R  browser/new.xml\0browser/old.xml\0"),
    "renamed or copied",
  );
  await assertRejects(
    () => porcelainZPaths("A  browser/new.xml\0"),
    "unsupported git status",
  );
  await assertRejects(
    () => porcelainZPaths(" M ../foreign.xml\0"),
    "foreign git status path",
  );
  await assertRejects(
    () => porcelainZPaths(" M browser/daylight/update.xml"),
    "terminator",
  );
});

Deno.test("applying planned writes preserves caller-owned temporary files", async () => {
  const feed = validateReleaseFeed(exactFeedBytes());
  const write = planEndpointWrites(feed, emptyFiles())[0];
  const root = await Deno.makeTempDir({ prefix: "daylight-temp-owner-" });
  try {
    const endpoint = `${root}/${write.path}`;
    await Deno.mkdir(endpoint.substring(0, endpoint.lastIndexOf("/")), {
      recursive: true,
    });
    const foreign = bytes("caller-owned recovery data");
    await Deno.writeFile(`${endpoint}.tmp-daylight`, foreign);
    await assertRejects(
      () => applyEndpointWrites(root, [write]),
      "exists",
    );
    assertEquals(await Deno.readFile(`${endpoint}.tmp-daylight`), foreign);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("applying planned writes preserves unrelated bytes and refuses symlinked endpoints", async () => {
  const feed = validateReleaseFeed(exactFeedBytes());
  const root = await Deno.makeTempDir({ prefix: "daylight-plan-" });
  try {
    const files = emptyFiles();
    const writes = planEndpointWrites(feed, files);
    for (const path of [...DAYLIGHT_ENDPOINTS, UNSUPPORTED_ENDPOINT]) {
      const full = `${root}/${path}`;
      await Deno.mkdir(full.substring(0, full.lastIndexOf("/")), {
        recursive: true,
      });
      await Deno.writeFile(full, files[path]);
    }
    const unrelated = `${root}/browser/stable/Linux/x86_64/update.xml`;
    await Deno.mkdir(unrelated.substring(0, unrelated.lastIndexOf("/")), {
      recursive: true,
    });
    await Deno.writeFile(unrelated, bytes("stable hold bytes"));
    await applyEndpointWrites(root, writes);
    assertEquals(planEndpointWrites(feed, await readEndpointMap(root)), []);
    assertEquals(await Deno.readFile(unrelated), bytes("stable hold bytes"));

    const linked = `${root}/${DAYLIGHT_ENDPOINTS[0]}`;
    await Deno.remove(linked);
    await Deno.symlink("/tmp/foreign", linked);
    await assertRejects(() => applyEndpointWrites(root, writes), "symlink");

    await Deno.remove(linked);
    const endpointParent = linked.substring(0, linked.lastIndexOf("/"));
    await Deno.remove(endpointParent, { recursive: true });
    await Deno.symlink(`${root}/foreign-target`, endpointParent);
    await assertRejects(() => applyEndpointWrites(root, writes), "symlink");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

async function readEndpointMap(
  root: string,
): Promise<Record<string, Uint8Array>> {
  const result: Record<string, Uint8Array> = {};
  for (const path of [...DAYLIGHT_ENDPOINTS, UNSUPPORTED_ENDPOINT]) {
    result[path] = await Deno.readFile(`${root}/${path}`);
  }
  return result;
}

async function writeEndpointMap(
  root: string,
  files: Record<string, Uint8Array>,
): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = `${root}/${path}`;
    await Deno.mkdir(full.substring(0, full.lastIndexOf("/")), {
      recursive: true,
    });
    await Deno.writeFile(full, content);
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  const output = await new Deno.Command("git", {
    args: ["-C", cwd, ...args],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!output.success) {
    throw new Error(
      `git ${args[0]} failed: ${new TextDecoder().decode(output.stderr)}`,
    );
  }
  return new TextDecoder().decode(output.stdout).trim();
}

async function run(args: string[], cwd: string): Promise<void> {
  const output = await new Deno.Command(args[0], {
    args: args.slice(1),
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!output.success) throw new Error(new TextDecoder().decode(output.stderr));
}

Deno.test("git publish rebases onto a concurrent Stable commit without force pushing or losing it", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "daylight-git-race-" });
  try {
    await run(
      ["git", "init", "--bare", "--initial-branch=main", "remote.git"],
      tmp,
    );
    await run(["git", "clone", "remote.git", "seed"], tmp);
    const seed = `${tmp}/seed`;
    await git(seed, ["config", "user.name", "fixture"]);
    await git(seed, ["config", "user.email", "fixture@example.invalid"]);
    await Deno.writeTextFile(`${seed}/README.md`, "base\n");
    for (const [path, content] of Object.entries(emptyFiles())) {
      const full = `${seed}/${path}`;
      await Deno.mkdir(full.substring(0, full.lastIndexOf("/")), {
        recursive: true,
      });
      await Deno.writeFile(full, content);
    }
    await git(seed, ["add", "README.md", "browser"]);
    await git(seed, ["commit", "-m", "base"]);
    await git(seed, ["push", "origin", "HEAD:main"]);

    await run(["git", "clone", "remote.git", "work"], tmp);
    const work = `${tmp}/work`;
    await git(work, ["checkout", "--detach", "HEAD"]);
    assertEquals(
      await git(work, ["rev-parse", "--abbrev-ref", "HEAD"]),
      "HEAD",
    );
    const feed = validateReleaseFeed(exactFeedBytes());
    const writes = planEndpointWrites(feed, await readEndpointMap(work));
    assertEquals(writes.length, DAYLIGHT_ENDPOINTS.length);
    await applyEndpointWrites(work, writes);

    await run(["git", "clone", "remote.git", "stable"], tmp);
    const stable = `${tmp}/stable`;
    await git(stable, ["config", "user.name", "stable"]);
    await git(stable, ["config", "user.email", "stable@example.invalid"]);
    await Deno.writeTextFile(`${stable}/README.md`, "base\nstable priority\n");
    await git(stable, ["add", "README.md"]);
    await git(stable, ["commit", "-m", "stable concurrent change"]);
    await git(stable, ["push", "origin", "HEAD:main"]);

    const result = await commitAndPush(
      work,
      "import daylight fixture",
      writes.map((write) => write.path),
      3,
    );
    assertEquals(result.status, "updated");
    await run(["git", "clone", "remote.git", "check"], tmp);
    const check = `${tmp}/check`;
    assertEquals(
      await Deno.readTextFile(`${check}/README.md`),
      "base\nstable priority\n",
    );
    for (const write of writes) {
      assertEquals(await Deno.readFile(`${check}/${write.path}`), write.bytes);
    }
    assertEquals(
      await Deno.readFile(`${check}/${UNSUPPORTED_ENDPOINT}`),
      bytes(EMPTY_OFFER_XML),
    );
    assertEquals(planEndpointWrites(feed, await readEndpointMap(work)), []);
    assertEquals(
      await git(work, ["rev-parse", "--abbrev-ref", "HEAD"]),
      "HEAD",
    );
    assert((await git(check, ["rev-list", "--count", "HEAD"])).length > 0);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("git publish rejects concurrent incompatible Daylight changes preserved by rebase", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "daylight-git-incompatible-" });
  try {
    await run(
      ["git", "init", "--bare", "--initial-branch=main", "remote.git"],
      tmp,
    );
    await run(["git", "clone", "remote.git", "seed"], tmp);
    const seed = `${tmp}/seed`;
    await git(seed, ["config", "user.name", "fixture"]);
    await git(seed, ["config", "user.email", "fixture@example.invalid"]);

    const feed = validateReleaseFeed(exactFeedBytes());
    const untouchedPath = "browser/daylight/Linux/x86_64/update.xml";
    const seedFiles = emptyFiles();
    const desiredUntouched = planEndpointWrites(feed, emptyFiles()).find(
      (write) => write.path === untouchedPath,
    );
    assert(desiredUntouched);
    seedFiles[untouchedPath] = desiredUntouched.bytes;
    await writeEndpointMap(seed, seedFiles);
    await Deno.writeTextFile(`${seed}/README.md`, "base\n");
    await git(seed, ["add", "README.md", "browser"]);
    await git(seed, ["commit", "-m", "base"]);
    await git(seed, ["push", "origin", "HEAD:main"]);

    await run(["git", "clone", "remote.git", "work"], tmp);
    const work = `${tmp}/work`;
    await git(work, ["checkout", "--detach", "HEAD"]);
    const writes = planEndpointWrites(feed, await readEndpointMap(work));
    assertEquals(writes.length, DAYLIGHT_ENDPOINTS.length - 1);
    assert(!writes.some((write) => write.path === untouchedPath));
    await applyEndpointWrites(work, writes);

    await run(["git", "clone", "remote.git", "concurrent"], tmp);
    const concurrent = `${tmp}/concurrent`;
    await git(concurrent, ["config", "user.name", "concurrent"]);
    await git(concurrent, [
      "config",
      "user.email",
      "concurrent@example.invalid",
    ]);
    const incompatible = bytes(endpointXml("linux", "12.21.8-daylight.1"));
    await Deno.writeFile(`${concurrent}/${untouchedPath}`, incompatible);
    await git(concurrent, ["add", untouchedPath]);
    await git(concurrent, ["commit", "-m", "incompatible daylight race"]);
    await git(concurrent, ["push", "origin", "HEAD:main"]);

    await assertRejects(
      () =>
        commitAndPush(
          work,
          "import daylight fixture",
          writes.map((write) => write.path),
          3,
        ),
      "exact Daylight endpoint bytes",
    );

    await run(["git", "clone", "remote.git", "check"], tmp);
    const check = `${tmp}/check`;
    assertEquals(
      await Deno.readFile(`${check}/${untouchedPath}`),
      incompatible,
    );
    assertEquals(
      await Deno.readFile(`${check}/${UNSUPPORTED_ENDPOINT}`),
      bytes(EMPTY_OFFER_XML),
    );
    const subjects = await git(check, ["log", "--format=%s", "HEAD"]);
    assert(!subjects.split("\n").includes("import daylight fixture"));
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("stable writer priority detector only treats active Stable workflow runs as busy", () => {
  const stablePath = ".github/workflows/update-stable-updatexml-files-v2.yml";
  assertEquals(
    busyStableRuns([
      { path: stablePath, status: "completed" },
      {
        path: ".github/workflows/daylight-update-feed.yml",
        status: "in_progress",
      },
    ]),
    [],
  );
  assertEquals(
    busyStableRuns([
      { path: stablePath, status: "queued" },
      {
        path: ".github/workflows/update-stable-updatexml-files.yml",
        status: "in_progress",
      },
    ]).sort(),
    [stablePath, ".github/workflows/update-stable-updatexml-files.yml"].sort(),
  );
});

Deno.test("public deployment verification compares exact hashes with bounded retries", async () => {
  const feed = validateReleaseFeed(exactFeedBytes());
  const expected = plannedFiles(feed);
  let calls = 0;
  const urls: string[] = [];
  const flaky = (url: string) => {
    urls.push(url);
    calls += 1;
    if (calls <= 5) {
      return Promise.resolve({ status: 200, body: bytes("stale") });
    }
    const path = new URL(url).pathname.slice(1);
    return Promise.resolve({ status: 200, body: expected[path] });
  };
  const result = await verifyPublicEndpoints({
    expected,
    tag: TAG,
    attempts: 2,
    fetcher: flaky,
    sleeper: () => Promise.resolve(),
  });
  assertEquals(
    Object.keys(result.hashes).sort(),
    [...DAYLIGHT_ENDPOINTS, UNSUPPORTED_ENDPOINT].sort(),
  );
  assertEquals(
    result.hashes[UNSUPPORTED_ENDPOINT],
    sha256(bytes(EMPTY_OFFER_XML)),
  );
  assertEquals(calls, 10);
  assert(urls[0].startsWith("https://updates.floorp.app/browser/daylight/"));
  assert(urls[0].includes(`release=${encodeURIComponent(TAG)}`));
  assert(urls[0].includes("attempt=1"));

  await assertRejects(() =>
    verifyPublicEndpoints({
      expected,
      tag: TAG,
      attempts: 2,
      fetcher: () => Promise.resolve({ status: 200, body: bytes("stale") }),
      sleeper: () => Promise.resolve(),
    }), "did not converge");

  await assertRejects(() =>
    verifyPublicEndpoints({
      expected,
      tag: TAG,
      attempts: 1,
      fetcher: () => Promise.resolve({ status: 302, body: new Uint8Array() }),
      sleeper: () => Promise.resolve(),
    }), "did not converge");
});

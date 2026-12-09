import { createHash } from "node:crypto";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  advancePublication,
  type CandidateIdentity,
  initialPublicationState,
  placePublicationHold,
} from "./channel-publication-state.ts";
import {
  describeSharedChanges,
  openSharedPublicationQueue,
  type SharedCommand,
  type SharedSnapshot,
} from "./shared-publication-queue.ts";
import { canonicalJson } from "./stable-update-v2.ts";

const SHA256 = `sha256:${"a".repeat(64)}`;
const SOURCE = "b".repeat(40);
const TARGET = "local-pages";
const ORIGIN = "https://updates.example.test";
const STABLE = [
  "WINNT/x86_64",
  "Linux/x86_64",
  "Linux/aarch64",
  "Darwin/x86_64",
  "Darwin/aarch64",
].map((target) => `browser/stable/${target}/update.xml`);
const DAYLIGHT = "browser/daylight/Linux/x86_64/update.xml";
const STARLIGHT = "browser/starlight/Linux/x86_64/update.xml";
const NOTIFICATIONS = "notifications/v1/notifications.json";
const FLASCO = "experiments/experiments.json";
const LEGACY = "browser/12.21.3/Linux/x86_64/update.xml";
const CANDIDATE: CandidateIdentity = {
  channel: "stable",
  generation: 7,
  candidateId: "stable-7",
  inputDigest: SHA256,
  sourceCommit: SOURCE,
};
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function assertEquals(actual: unknown, expected: unknown): void {
  if (canonicalJson(actual) !== canonicalJson(expected)) {
    throw new Error(
      `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

async function assertRejects(action: Promise<unknown>, expected: string) {
  try {
    await action;
  } catch (error) {
    if (error instanceof Error && error.message.includes(expected)) return;
    throw new Error(`expected rejection containing "${expected}"`, {
      cause: error,
    });
  }
  throw new Error(`expected rejection containing "${expected}"`);
}

async function git(repo: string, args: string[], input = ""): Promise<string> {
  const child = new Deno.Command("git", {
    cwd: repo,
    args,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(encoder.encode(input));
  await writer.close();
  const result = await child.output();
  if (!result.success) throw new Error(decoder.decode(result.stderr));
  return decoder.decode(result.stdout).trim();
}

async function commit(
  repo: string,
  parent: string | null,
  files: Record<string, string>,
) {
  await git(repo, parent ? ["read-tree", parent] : ["read-tree", "--empty"]);
  for (const [path, contents] of Object.entries(files)) {
    const blob = await git(repo, ["hash-object", "-w", "--stdin"], contents);
    await git(repo, [
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${blob},${path}`,
    ]);
  }
  const tree = await git(repo, ["write-tree"]);
  return git(repo, [
    "-c",
    "user.name=Offline Test",
    "-c",
    "user.email=offline@example.test",
    "commit-tree",
    tree,
    ...(parent ? ["-p", parent] : []),
    "-m",
    "Offline fixture",
  ]);
}

function preparedStable() {
  let state = initialPublicationState("stable");
  for (
    const evidence of [
      { stage: "candidate" },
      {
        stage: "pin-merged",
        pinCommit: SOURCE,
        runtimeCommit: SOURCE,
        proofDigest: SHA256,
      },
      { stage: "verified", proofDigest: SHA256 },
      { stage: "signed", proofDigest: SHA256 },
      { stage: "released", releaseId: "release-7", proofDigest: SHA256 },
    ]
  ) {
    state = advancePublication(state, {
      expectedRevision: state.revision,
      identity: CANDIDATE,
      evidence,
    }).state;
  }
  return state;
}

async function fixture() {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "floorp-shared-cas-" }),
  );
  const cleanup = async () => {
    if (
      !isAbsolute(root) || await Deno.realPath(root) !== resolve(root) ||
      !basename(root).startsWith("floorp-shared-cas-")
    ) throw new Error("refusing to remove an unexpected test directory");
    await Deno.remove(root, { recursive: true });
  };
  const repo = join(root, "scratch.git");
  await git(root, ["init", "--bare", repo]);
  const base = await commit(repo, null, {
    ...Object.fromEntries(
      STABLE.map((path) => [path, "<updates>old</updates>"]),
    ),
    [DAYLIGHT]: "<updates/>",
    [STARLIGHT]: "<updates>starlight</updates>",
    [NOTIFICATIONS]: "{}",
    [FLASCO]: "{}",
    [LEGACY]: "<updates/>",
  });
  const queue = await openSharedPublicationQueue(repo);
  const initial = await queue.initialize(base, {
    publicOrigin: ORIGIN,
    deploymentTarget: TARGET,
    channels: {
      stable: { paths: STABLE, publication: preparedStable() },
      daylight: {
        paths: [DAYLIGHT],
        publication: placePublicationHold(initialPublicationState("daylight"), {
          channel: "daylight",
          expectedRevision: 0,
          reason: "Existing Daylight hold",
          proofDigest: SHA256,
        }).state,
      },
      starlight: {
        paths: [STARLIGHT],
        publication: initialPublicationState("starlight"),
      },
    },
  });
  const apply = (snapshot: SharedSnapshot, command: SharedCommand) =>
    queue.apply(snapshot.objectId, command);
  return { repo, base, queue, initial, apply, cleanup };
}

function proof(snapshot: SharedSnapshot, deploymentId: string) {
  const active = snapshot.state.active!;
  return Object.entries(active.endpoints!).map(([channel, expected]) => {
    const report = {
      schemaVersion: 1 as const,
      channel,
      generation: expected.generation,
      hold: expected.hold,
      publicOrigin: ORIGIN,
      deploymentTarget: TARGET,
      updatesCommit: active.commit!,
      deploymentId,
      endpointSetDigest: expected.digest,
    };
    return {
      report,
      proofDigest: `sha256:${
        createHash("sha256").update(canonicalJson(report)).digest("hex")
      }`,
    };
  });
}

async function start(
  f: Awaited<ReturnType<typeof fixture>>,
  state: SharedSnapshot,
  sequence: number,
  deploymentId: string,
  result: "complete" | "partial" | "failed" = "complete",
) {
  const fence = state.state.active!.fence;
  state =
    (await f.apply(state, { kind: "begin-deploy", fence, sequence })).snapshot;
  return (await f.apply(state, {
    kind: "record-deploy",
    fence,
    sequence,
    receipt: {
      updatesCommit: state.state.active!.commit!,
      deploymentTarget: TARGET,
      deploymentId,
      result,
      proofDigest: SHA256,
    },
  })).snapshot;
}

Deno.test("a single fence spans release commit, exact deployment, and all channel proofs", async () => {
  const f = await fixture();
  try {
    const { repo, base, initial, apply } = f;
    const release = await commit(
      repo,
      base,
      Object.fromEntries(
        STABLE.map((path) => [path, "<updates>new</updates>"]),
      ),
    );
    const request = {
      id: "release-7",
      producer: "release",
      identity: CANDIDATE,
      changesDigest: (await describeSharedChanges(repo, base, release)).digest,
    } as const;
    let state = (await apply(initial, { kind: "enqueue", request })).snapshot;
    state = (await apply(state, { kind: "claim", id: request.id })).snapshot;
    const fence = state.state.active!.fence;
    state =
      (await apply(state, { kind: "publish-commit", fence, commit: release }))
        .snapshot;
    const unrelated = await commit(repo, release, {
      [NOTIFICATIONS]: '{"notice":1}',
    });
    state = (await apply(state, {
      kind: "enqueue",
      request: {
        id: "notice",
        producer: "notifications",
        changesDigest:
          (await describeSharedChanges(repo, release, unrelated)).digest,
      },
    })).snapshot;
    await assertRejects(apply(state, { kind: "claim", id: "notice" }), "fence");
    await assertRejects(
      apply(state, { kind: "publish-commit", fence, commit: unrelated }),
      "commit",
    );
    const deployed = await start(f, state, 1, "deploy-release");
    assertEquals(deployed.state.channels.stable!.publication.published, null);
    const proofs = proof(deployed, "deploy-release");
    await assertRejects(
      apply(deployed, {
        kind: "complete",
        fence,
        proofs: proofs.slice(1),
      }),
      "every channel",
    );
    await assertRejects(
      apply(deployed, {
        kind: "complete",
        fence,
        proofs: proof(deployed, "wrong-deployment"),
      }),
      "deployment",
    );
    const done =
      (await apply(deployed, { kind: "complete", fence, proofs })).snapshot;
    assertEquals(
      done.state.channels.stable!.publication.published?.identity,
      CANDIDATE,
    );
    assertEquals(
      done.state.channels.daylight!.publication,
      initial.state.channels.daylight!.publication,
    );
    assertEquals(
      done.state.channels.starlight!.publication,
      initial.state.channels.starlight!.publication,
    );
    assertEquals(done.state.queue.map(({ id }) => id), ["notice"]);
    assertEquals(
      (await apply(done, { kind: "complete", fence, proofs })).changed,
      false,
    );
    assertEquals(
      (await apply(done, { kind: "enqueue", request })).changed,
      false,
    );
    assertEquals((await f.queue.read()).objectId, done.objectId);
  } finally {
    await f.cleanup();
  }
});

Deno.test("CAS admits one concurrent mutation and FIFO survives reopening the coordinator", async () => {
  const f = await fixture();
  try {
    const first = {
      id: "a",
      producer: "notifications",
      changesDigest: SHA256,
    } as const;
    const second = {
      id: "b",
      producer: "flasco",
      changesDigest: SHA256,
    } as const;
    const results = await Promise.allSettled(
      [first, second].map((request) =>
        f.apply(f.initial, { kind: "enqueue", request })
      ),
    );
    assertEquals(
      results.filter(({ status }) => status === "fulfilled").length,
      1,
    );
    const reopened = await openSharedPublicationQueue(f.repo);
    let current = await reopened.read();
    const winner = current.state.queue[0];
    const loser = winner.id === first.id ? second : first;
    current = (await reopened.apply(current.objectId, {
      kind: "enqueue",
      request: loser,
    })).snapshot;
    await assertRejects(
      reopened.apply(current.objectId, { kind: "claim", id: loser.id }),
      "head",
    );
    const claimed =
      (await reopened.apply(current.objectId, { kind: "claim", id: winner.id }))
        .snapshot;
    assertEquals(claimed.state.active?.request.id, winner.id);
    assertEquals(claimed.state.queue.map(({ id }) => id), [loser.id]);
    await assertRejects(
      reopened.apply(claimed.objectId, {
        kind: "enqueue",
        request: { ...winner, changesDigest: `sha256:${"1".repeat(64)}` },
      }),
      "different",
    );
  } finally {
    await f.cleanup();
  }
});

Deno.test("pending and partial provider attempts retain the fence; stale outcomes cannot advance it", async () => {
  const f = await fixture();
  try {
    const write = await commit(f.repo, f.base, {
      [FLASCO]: '{"enabled":false}',
    });
    let state = (await f.apply(f.initial, {
      kind: "enqueue",
      request: {
        id: "flasco-1",
        producer: "flasco",
        changesDigest:
          (await describeSharedChanges(f.repo, f.base, write)).digest,
      },
    })).snapshot;
    state = (await f.apply(state, { kind: "claim", id: "flasco-1" })).snapshot;
    const fence = state.state.active!.fence;
    state =
      (await f.apply(state, { kind: "publish-commit", fence, commit: write }))
        .snapshot;
    state = (await f.apply(state, { kind: "begin-deploy", fence, sequence: 1 }))
      .snapshot;
    const reopened = await openSharedPublicationQueue(f.repo);
    state = await reopened.read();
    assertEquals(
      (await f.apply(state, { kind: "begin-deploy", fence, sequence: 1 }))
        .changed,
      false,
    );
    await assertRejects(
      f.apply(state, { kind: "begin-deploy", fence, sequence: 2 }),
      "pending",
    );
    const firstReceipt = {
      updatesCommit: write,
      deploymentTarget: TARGET,
      deploymentId: "partial-1",
      result: "partial",
      proofDigest: SHA256,
    } as const;
    state = (await f.apply(state, {
      kind: "record-deploy",
      fence,
      sequence: 1,
      receipt: firstReceipt,
    })).snapshot;
    await assertRejects(
      f.apply(state, {
        kind: "complete",
        fence,
        proofs: proof(state, "partial-1"),
      }),
      "complete deployment",
    );
    state = await start(f, state, 2, "failed-2", "failed");
    await assertRejects(
      f.apply(state, {
        kind: "record-deploy",
        fence,
        sequence: 1,
        receipt: {
          ...firstReceipt,
          result: "complete",
        },
      }),
      "attempt",
    );
    state = await start(f, state, 3, "success-3");
    await assertRejects(
      f.apply(state, { kind: "begin-deploy", fence, sequence: 4 }),
      "reconcile",
    );
    await assertRejects(
      f.apply(state, {
        kind: "record-public-failure",
        fence,
        sequence: 3,
        deploymentId: "failed-2",
        proofDigest: SHA256,
      }),
      "deployment",
    );
    const failure = {
      kind: "record-public-failure",
      fence,
      sequence: 3,
      deploymentId: "success-3",
      proofDigest: SHA256,
    } as const;
    state = (await f.apply(state, failure)).snapshot;
    assertEquals((await f.apply(state, failure)).changed, false);
    await assertRejects(
      f.apply(state, {
        kind: "complete",
        fence,
        proofs: proof(state, "success-3"),
      }),
      "complete deployment",
    );
    state = await start(f, state, 4, "success-4");
    const completed = (await f.apply(state, {
      kind: "complete",
      fence,
      proofs: proof(state, "success-4"),
    })).snapshot;
    assertEquals(completed.state.completed[0].fence, fence);
    assertEquals(completed.state.channels, f.initial.state.channels);
  } finally {
    await f.cleanup();
  }
});

Deno.test("notification, Flasco and legacy producers cannot change a browser channel or move a stale base", async () => {
  const f = await fixture();
  try {
    for (
      const [id, producer, path] of [
        ["n", "notifications", NOTIFICATIONS],
        ["f", "flasco", FLASCO],
        ["l", "legacy", LEGACY],
      ] as const
    ) {
      let current = await f.queue.read();
      const base = current.state.main;
      const safe = await commit(f.repo, base, { [path]: id });
      const bypass = await commit(f.repo, base, {
        [path]: id,
        [DAYLIGHT]: "<updates>offer</updates>",
      });
      current = (await f.apply(current, {
        kind: "enqueue",
        request: {
          id,
          producer,
          changesDigest:
            (await describeSharedChanges(f.repo, base, safe)).digest,
        },
      })).snapshot;
      current = (await f.apply(current, { kind: "claim", id })).snapshot;
      const fence = current.state.active!.fence;
      await assertRejects(
        f.apply(current, { kind: "publish-commit", fence, commit: bypass }),
        "path",
      );
      if (base !== f.base) {
        const stale = await commit(f.repo, f.base, { [path]: id });
        await assertRejects(
          f.apply(current, { kind: "publish-commit", fence, commit: stale }),
          "parent",
        );
      }
      current = (await f.apply(current, {
        kind: "publish-commit",
        fence,
        commit: safe,
      })).snapshot;
      current = await start(f, current, 1, id);
      current = (await f.apply(current, {
        kind: "complete",
        fence,
        proofs: proof(current, id),
      })).snapshot;
      assertEquals(current.state.channels, f.initial.state.channels);
    }
  } finally {
    await f.cleanup();
  }
});

Deno.test("out-of-band main changes are fenced and an existing hold blocks release enqueue", async () => {
  const f = await fixture();
  try {
    const { initial, apply, repo, base } = f;
    await assertRejects(
      apply(initial, {
        kind: "enqueue",
        request: {
          id: "held-release",
          producer: "release",
          identity: { ...CANDIDATE, channel: "daylight" },
          changesDigest: SHA256,
        },
      }),
      "hold",
    );
    const outside = await commit(repo, base, {
      [NOTIFICATIONS]: "out of band",
    });
    const unrelatedRef = "refs/floorp-simulation/unrelated";
    await git(repo, ["update-ref", unrelatedRef, base]);
    await git(repo, [
      "symbolic-ref",
      "refs/floorp-simulation/main",
      unrelatedRef,
    ]);
    await assertRejects(f.queue.read(), "symbolic");
    assertEquals(await git(repo, ["rev-parse", unrelatedRef]), base);
    await git(repo, [
      "update-ref",
      "--no-deref",
      "refs/floorp-simulation/main",
      outside,
    ]);
    await assertRejects(f.queue.read(), "main drift");
  } finally {
    await f.cleanup();
  }
});

Deno.test("hold writes latch before deployment and a later ordinary release cannot clear them", async () => {
  const f = await fixture();
  try {
    const heldCommit = await commit(
      f.repo,
      f.base,
      Object.fromEntries(
        STABLE.map((path) => [path, "<updates/>"]),
      ),
    );
    const request = {
      id: "hold-stable",
      producer: "hold",
      channel: "stable",
      reason: "Stop Stable offers",
      proofDigest: SHA256,
      changesDigest:
        (await describeSharedChanges(f.repo, f.base, heldCommit)).digest,
    } as const;
    let state =
      (await f.apply(f.initial, { kind: "enqueue", request })).snapshot;
    state = (await f.apply(state, { kind: "claim", id: request.id })).snapshot;
    const fence = state.state.active!.fence;
    state = (await f.apply(state, {
      kind: "publish-commit",
      fence,
      commit: heldCommit,
    })).snapshot;
    assertEquals(
      state.state.channels.stable!.publication.hold?.reason,
      request.reason,
    );
    state = await start(f, state, 1, "hold-deployment");
    const proved = proof(state, "hold-deployment");
    state = (await f.apply(state, { kind: "complete", fence, proofs: proved }))
      .snapshot;
    assertEquals(state.state.channels.stable!.publication.published, null);
    await assertRejects(
      f.apply(state, {
        kind: "enqueue",
        request: {
          id: "try-release",
          producer: "release",
          identity: CANDIDATE,
          changesDigest: SHA256,
        },
      }),
      "hold",
    );
  } finally {
    await f.cleanup();
  }
});

function snapshotNotice(channel: "daylight" | "starlight"): string {
  return JSON.stringify({
    schemaVersion: 2,
    channel,
    generatedAt: "2026-12-09T00:00:00Z",
    notifications: [{
      id: `queue-fixture-${channel}`,
      revision: 1,
      priority: "info",
      content: { en: { message: "Offline queue notification fixture." } },
    }],
  });
}

Deno.test("scoped notifications own exactly one channel path and preserve the browser ledger and v1 bytes", async () => {
  const f = await fixture();
  try {
    let state = f.initial;
    for (
      const [channel, other] of [["daylight", "starlight"], [
        "starlight",
        "daylight",
      ]] as const
    ) {
      const base = state.state.main;
      const path = `notifications/v2/${channel}/notifications.json`;
      const sibling = `notifications/v2/${other}/notifications.json`;
      const payload = snapshotNotice(channel);
      const expected = await commit(f.repo, base, { [path]: payload });
      const cross = await commit(f.repo, base, { [sibling]: payload });
      const mixture = await commit(f.repo, base, {
        [path]: payload,
        [NOTIFICATIONS]: payload,
      });
      const request = {
        id: `notice-${channel}`,
        producer: "notifications",
        channel,
        changesDigest:
          (await describeSharedChanges(f.repo, base, expected)).digest,
      } as const;
      state = (await f.apply(state, { kind: "enqueue", request })).snapshot;
      state =
        (await f.apply(state, { kind: "claim", id: request.id })).snapshot;
      const fence = state.state.active!.fence;
      await assertRejects(
        f.apply(state, { kind: "publish-commit", fence, commit: cross }),
        "path",
      );
      await assertRejects(
        f.apply(state, { kind: "publish-commit", fence, commit: mixture }),
        "path",
      );
      state = (await f.apply(state, {
        kind: "publish-commit",
        fence,
        commit: expected,
      })).snapshot;
      state = await start(f, state, 1, request.id);
      state = (await f.apply(state, {
        kind: "complete",
        fence,
        proofs: proof(state, request.id),
      })).snapshot;
      assertEquals(state.state.channels, f.initial.state.channels);
      assertEquals(
        await git(f.repo, ["show", `${state.state.main}:${path}`]),
        payload,
      );
      assertEquals(
        await git(f.repo, ["show", `${state.state.main}:${NOTIFICATIONS}`]),
        await git(f.repo, ["show", `${f.base}:${NOTIFICATIONS}`]),
      );
    }
  } finally {
    await f.cleanup();
  }
});

Deno.test("scoped notification requests verify the exact blob even when the path and intent match", async () => {
  const f = await fixture();
  try {
    const path = "notifications/v2/daylight/notifications.json";
    const candidate = await commit(f.repo, f.base, {
      [path]: snapshotNotice("starlight"),
    });
    const request = {
      id: "wrong-notification-root",
      producer: "notifications",
      channel: "daylight",
      changesDigest:
        (await describeSharedChanges(f.repo, f.base, candidate)).digest,
    } as const;
    let state =
      (await f.apply(f.initial, { kind: "enqueue", request })).snapshot;
    state = (await f.apply(state, { kind: "claim", id: request.id })).snapshot;
    await assertRejects(
      f.apply(state, {
        kind: "publish-commit",
        fence: state.state.active!.fence,
        commit: candidate,
      }),
      "channel",
    );
    assertEquals((await f.queue.read()).objectId, state.objectId);
    assertEquals((await f.queue.read()).state.main, f.base);
  } finally {
    await f.cleanup();
  }
});

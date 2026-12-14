import machineVersions from "./fixtures/channel-machine-versions.json" with {
  type: "json",
};
import {
  notificationFeedPath,
  validateNotificationFeed,
  validateNotificationPayload,
  validateSnapshotNotificationFeed,
} from "./notifications-common.ts";

const encoder = new TextEncoder();

function assertEquals(actual: unknown, expected: unknown) {
  if (actual !== expected) {
    throw new Error(`expected ${expected}, got ${actual}`);
  }
}

function assertRejects(action: () => unknown, expected: string) {
  try {
    action();
  } catch (error) {
    if (error instanceof Error && error.message.includes(expected)) return;
    throw new Error(`expected rejection containing ${expected}`, {
      cause: error,
    });
  }
  throw new Error(`expected rejection containing ${expected}`);
}

function fixture(channel: "daylight" | "starlight" = "daylight") {
  const base = channel === "daylight" ? "12.21.5" : "0.1.0";
  return {
    schemaVersion: 2,
    channel,
    generatedAt: "2026-12-09T00:00:00Z",
    notifications: [{
      id: `fixture-${channel}`,
      revision: 1,
      priority: "info",
      content: { en: { message: "Offline notification fixture only." } },
      targeting: {
        appVersion: {
          min: `${base}-${channel}.9`,
          max: `${base}-${channel}.11`,
        },
        firefoxVersion: { min: "162.0b2", max: "162.0b4" },
      },
    }],
  };
}

function bytes(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

Deno.test("snapshot authoring always selects the requested canonical channel path", () => {
  for (const channel of ["daylight", "starlight"] as const) {
    const expected = `notifications/v2/${channel}/notifications.json`;
    assertEquals(notificationFeedPath(channel), expected);
    assertEquals(
      validateNotificationPayload(bytes(fixture(channel)), channel).path,
      expected,
    );
    const other = channel === "daylight" ? "starlight" : "daylight";
    assertRejects(
      () => validateNotificationPayload(bytes(fixture(other)), channel),
      "channel",
    );
    assertRejects(
      () =>
        validateNotificationPayload(
          bytes({ ...fixture(channel), schemaVersion: 1 }),
          channel,
        ),
      "schemaVersion",
    );
  }
  assertRejects(() => notificationFeedPath("beta"), "channel");
  assertRejects(() => notificationFeedPath("../daylight"), "channel");
  assertEquals(
    notificationFeedPath("stable"),
    "notifications/v1/notifications.json",
  );
  assertRejects(
    () => validateNotificationPayload(bytes(fixture())),
    "schemaVersion",
  );
});

Deno.test("machine bounds preserve decimal ordering at large values", () => {
  const day = fixture();
  const change = (min: string, max: string) => ({
    ...day,
    notifications: [{
      ...day.notifications[0],
      targeting: { appVersion: { min, max } },
    }],
  });
  for (
    const [min, max] of [
      ["12.21.5-daylight.9", "12.21.5-daylight.11"],
      ["12.21.5-daylight.9", "12.21.5-daylight.9"],
      ["12.9.5-daylight.9", "12.10.5-daylight.10"],
      [
        "12.21.5-daylight.9007199254740992",
        "12.21.5-daylight.9007199254740993",
      ],
      ["9007199254740992.1.0-daylight.11", "9007199254740993.1.0-daylight.12"],
    ]
  ) validateSnapshotNotificationFeed(change(min, max), "daylight");
  for (
    const [min, max] of [
      ["12.21.5-daylight.11", "12.21.5-daylight.9"],
      [
        "12.21.5-daylight.9007199254740993",
        "12.21.5-daylight.9007199254740992",
      ],
      ["9007199254740993.1.0-daylight.11", "9007199254740992.1.0-daylight.12"],
      ["12.21.6-daylight.9", "12.21.5-daylight.11"],
    ]
  ) {
    assertRejects(
      () => validateSnapshotNotificationFeed(change(min, max), "daylight"),
      "appVersion",
    );
  }
});

Deno.test("snapshot bounds follow the shared base and sequence ordering", async (t) => {
  for (
    const { name, local, remote, comparison } of machineVersions.orderCases
  ) {
    const channel = local.includes("-daylight.")
      ? "daylight"
      : local.includes("-starlight.")
      ? "starlight"
      : null;
    if (!channel || comparison === null) continue;
    await t.step(name, () => {
      const feed = fixture(channel);
      feed.notifications[0].targeting.appVersion = { min: local, max: remote };
      const validate = () => validateSnapshotNotificationFeed(feed, channel);
      if (comparison < 0) assertRejects(validate, "appVersion");
      else validate();
    });
  }
});

Deno.test("each supplied machine bound requires its channel, canonical base and positive sequence", () => {
  for (
    const version of [
      "12.21.5",
      "012.21.5-daylight.9",
      "12.21-daylight.9",
      "12.21.5-daylight.09",
      "12.21.5-daylight.0",
      "0.1.0-starlight.9",
      "12.21.5-daylight.9\n",
    ]
  ) {
    const day = fixture();
    day.notifications[0].targeting.appVersion.min = version;
    assertRejects(
      () => validateSnapshotNotificationFeed(day, "daylight"),
      "appVersion.min",
    );
  }
  const star = fixture("starlight");
  validateSnapshotNotificationFeed(star, "starlight");
  star.notifications[0].targeting.appVersion.max = "0.1.1-starlight.11";
  assertRejects(
    () => validateSnapshotNotificationFeed(star, "starlight"),
    "appVersion.max",
  );
});

Deno.test("Gecko bounds use the browser's beta grammar without guessing its comparator", () => {
  const day = fixture();
  for (
    const version of ["162.0", "162.0.1", "162.0b9", "162.0b100", "162.0.1b30"]
  ) {
    day.notifications[0].targeting.firefoxVersion.min = version;
    validateSnapshotNotificationFeed(day, "daylight");
  }
  for (
    const version of [
      "162.0b0",
      "162.0b01",
      "0162.0b1",
      "162.0-B1",
      "162.0a1",
      "162.0b1\n",
      "162",
      "162.0.1.0b1",
    ]
  ) {
    day.notifications[0].targeting.firefoxVersion.min = version;
    assertRejects(
      () => validateSnapshotNotificationFeed(day, "daylight"),
      "firefoxVersion.min",
    );
  }
});

Deno.test("snapshot content reuses the old validation, including revision and byte-size limits", () => {
  const day = fixture();
  day.notifications[0].revision = Number.MAX_SAFE_INTEGER;
  const payload = bytes(day);
  const padded = new Uint8Array(256 * 1024).fill(0x20);
  padded.set(payload);
  validateNotificationPayload(padded, "daylight");
  assertRejects(
    () =>
      validateNotificationPayload(
        new Uint8Array(padded.length + 1),
        "daylight",
      ),
    "256 KiB",
  );
  assertRejects(
    () =>
      validateNotificationPayload(
        Uint8Array.of(...payload.subarray(0, -1), 0xff, 0x7d),
        "daylight",
      ),
    "UTF-8",
  );
  day.notifications[0].revision = Number.MAX_SAFE_INTEGER + 1;
  assertRejects(
    () => validateSnapshotNotificationFeed(day, "daylight"),
    "revision",
  );
  assertRejects(() =>
    validateSnapshotNotificationFeed({
      ...day,
      notifications: [{ ...day.notifications[0], revision: 1, content: {} }],
    }, "daylight"), "locale");
});

Deno.test("legacy authoring still accepts unscoped v1 and its original version-bound strings", () => {
  const { notifications, generatedAt } = fixture();
  notifications[0].targeting.appVersion = { min: "12.21", max: "12.22" };
  notifications[0].targeting.firefoxVersion = { min: "162.0a1", max: "163.0" };
  const legacy = { schemaVersion: 1, generatedAt, notifications };
  validateNotificationFeed(legacy);
  assertEquals(
    validateNotificationPayload(bytes(legacy)).path,
    "notifications/v1/notifications.json",
  );
});

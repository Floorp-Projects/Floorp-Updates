function assert(
  condition: unknown,
  message = "assertion failed",
): asserts condition {
  if (!condition) throw new Error(message);
}

function assertThrows(
  fn: () => unknown,
  errorType: typeof Error,
  messageIncludes: string,
): void {
  try {
    fn();
  } catch (error) {
    if (error instanceof errorType && error.message.includes(messageIncludes)) {
      return;
    }
    throw error;
  }
  throw new Error("expected function to throw");
}

import { validateNotificationFeed } from "./notifications-common.ts";

function feedFixture() {
  return {
    schemaVersion: 1,
    generatedAt: "2026-11-29T00:00:00.000Z",
    notifications: [
      {
        id: "fixture-notification",
        revision: 1,
        priority: "warning",
        startAt: "2026-12-01T00:00:00.000Z",
        endAt: "2026-12-15T00:00:00.000Z",
        frequency: { once: true, maxImpressions: 1 },
        content: {
          "en-US": {
            message: "Fixture notification message for validation tests.",
            buttons: [
              {
                id: "open-design-settings",
                label: "Open settings",
                action: { type: "openUrl", url: "about:hub#/features/design" },
              },
            ],
          },
        },
      },
    ],
  };
}

Deno.test("production notification feed validates", () => {
  const payload = JSON.parse(
    Deno.readTextFileSync("notifications/v1/notifications.json"),
  );
  validateNotificationFeed(payload);
});

Deno.test("fixture feed validates", () => {
  validateNotificationFeed(feedFixture());
});

Deno.test("unsafe action URLs are rejected", () => {
  const payload = feedFixture();
  payload.notifications[0].content["en-US"].buttons[0].action.url =
    "javascript:alert(1)";
  assertThrows(() => validateNotificationFeed(payload), Error, "action.url");
});

Deno.test("external https action URLs are rejected", () => {
  const payload = feedFixture();
  payload.notifications[0].content["en-US"].buttons[0].action.url =
    "https://evil.example.com/phish";
  assertThrows(() => validateNotificationFeed(payload), Error, "action.url");
});

Deno.test("floorp.app lookalike hosts are rejected", () => {
  for (const host of ["floorp.app.evil.com", "evil-floorp.app"]) {
    const payload = feedFixture();
    payload.notifications[0].content["en-US"].buttons[0].action.url =
      `https://${host}/phish`;
    assertThrows(
      () => validateNotificationFeed(payload),
      Error,
      "action.url",
    );
  }
});

Deno.test("floorp.app and internal about URLs are accepted", () => {
  for (
    const url of [
      "about:hub#/features/design",
      "about:preferences",
      "https://floorp.app/",
      "https://blog.floorp.app/posts/nova",
    ]
  ) {
    const payload = feedFixture();
    payload.notifications[0].content["en-US"].buttons[0].action.url = url;
    validateNotificationFeed(payload);
  }
  const payload = feedFixture();
  payload.notifications[0].content["en-US"].buttons[0].action.url =
    "http://floorp.app/";
  assertThrows(() => validateNotificationFeed(payload), Error, "action.url");
});

Deno.test("impossible notification windows are rejected", () => {
  const payload = feedFixture();
  payload.notifications[0].startAt = "2026-12-10T00:00:00.000Z";
  payload.notifications[0].endAt = "2026-12-01T00:00:00.000Z";
  assertThrows(
    () => validateNotificationFeed(payload),
    Error,
    "endAt must be after startAt",
  );
  const equal = feedFixture();
  equal.notifications[0].startAt = "2026-12-10T00:00:00.000Z";
  equal.notifications[0].endAt = "2026-12-10T00:00:00.000Z";
  assertThrows(
    () => validateNotificationFeed(equal),
    Error,
    "endAt must be after startAt",
  );
});

Deno.test("timestamps require an explicit time zone", () => {
  for (const timestamp of ["", "2026-12-01T00:00:00"]) {
    for (const key of ["startAt", "endAt"] as const) {
      const payload = feedFixture();
      payload.notifications[0][key] = timestamp;
      assertThrows(() => validateNotificationFeed(payload), Error, key);
    }
  }
  const payload = feedFixture();
  payload.generatedAt = "2026-12-01";
  assertThrows(() => validateNotificationFeed(payload), Error, "generatedAt");
  payload.generatedAt = "2026-12-01T09:00:00+09:00";
  validateNotificationFeed(payload);
});

Deno.test("rejects entries with no localized content", () => {
  const payload = feedFixture();
  const notifications = [{ ...payload.notifications[0], content: {} }];
  assertThrows(
    () => validateNotificationFeed({ ...payload, notifications }),
    Error,
    "at least one locale",
  );
});

Deno.test("frequency fields reject non-finite numbers", () => {
  for (const key of ["maxImpressions", "cooldownHours"]) {
    const payload = feedFixture();
    const notifications = [{
      ...payload.notifications[0],
      frequency: { [key]: JSON.parse("1e400") },
    }];
    assertThrows(
      () => validateNotificationFeed({ ...payload, notifications }),
      Error,
      `frequency.${key}`,
    );
  }
});

Deno.test("pref targeting validates the operand type and operator", () => {
  const payload = feedFixture();
  const notification = payload.notifications[0];
  for (
    const [type, op, value] of [
      ["int", "eq", "1"],
      ["int", "in", [1, "2"]],
      ["int", "eq", 1.5],
      ["bool", "lt", true],
      ["int", "contains", 1],
    ]
  ) {
    const targeting = { prefs: [{ name: "floorp.example", type, op, value }] };
    assertThrows(
      () =>
        validateNotificationFeed({
          ...payload,
          notifications: [{ ...notification, targeting }],
        }),
      Error,
      "targeting.prefs[0]",
    );
  }
  validateNotificationFeed({
    ...payload,
    notifications: [{
      ...notification,
      targeting: {
        locales: [],
        prefs: [{
          name: "floorp.example",
          type: "int",
          op: "in",
          value: [1, 2],
        }],
      },
    }],
  });
});

Deno.test("empty feed is valid", () => {
  validateNotificationFeed({
    schemaVersion: 1,
    generatedAt: "2026-11-29T00:00:00.000Z",
    notifications: [],
  });
  const production = JSON.parse(
    Deno.readTextFileSync("notifications/v1/notifications.json"),
  ) as { notifications: unknown[] };
  assert(
    Array.isArray(production.notifications),
    "production feed keeps a notifications array",
  );
});

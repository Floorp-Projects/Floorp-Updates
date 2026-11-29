function assert(
  condition: unknown,
  message = "assertion failed",
): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEquals<T>(actual: T, expected: T): void {
  if (actual !== expected) {
    throw new Error(`expected ${String(expected)}, got ${String(actual)}`);
  }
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

function productionPayload(): {
  notifications: Array<
    {
      content: Record<
        string,
        { buttons: Array<{ action: { url: string } }> }
      >;
    }
  >;
} {
  return JSON.parse(
    Deno.readTextFileSync("notifications/v1/notifications.json"),
  );
}

Deno.test("production notification feed validates", () => {
  const payload = productionPayload();
  validateNotificationFeed(payload);
  assertEquals(payload.notifications.length, 1);
});

Deno.test("unsafe action URLs are rejected", () => {
  const payload = productionPayload();
  payload.notifications[0].content["en-US"].buttons[0].action.url =
    "javascript:alert(1)";
  assertThrows(() => validateNotificationFeed(payload), Error, "action.url");
});

Deno.test("external https action URLs are rejected", () => {
  const payload = productionPayload();
  payload.notifications[0].content["en-US"].buttons[0].action.url =
    "https://evil.example.com/phish";
  assertThrows(() => validateNotificationFeed(payload), Error, "action.url");
});

Deno.test("floorp.app lookalike hosts are rejected", () => {
  for (const host of ["floorp.app.evil.com", "evil-floorp.app"]) {
    const payload = productionPayload();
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
    const payload = productionPayload();
    payload.notifications[0].content["en-US"].buttons[0].action.url = url;
    validateNotificationFeed(payload);
  }
  const payload = productionPayload();
  payload.notifications[0].content["en-US"].buttons[0].action.url =
    "http://floorp.app/";
  assertThrows(() => validateNotificationFeed(payload), Error, "action.url");
});

Deno.test("notifications matching the production shape stay well formed", () => {
  const payload = productionPayload();
  validateNotificationFeed(payload);
  const notification = payload.notifications[0] as unknown as {
    id: string;
    revision: number;
    frequency?: { once?: boolean; maxImpressions?: number };
  };
  assert(notification.id.length > 0, "id present");
  assert(notification.revision >= 1, "positive revision");
  assert(
    notification.frequency?.maxImpressions === undefined ||
      notification.frequency.maxImpressions >= 1,
    "maxImpressions is positive when set",
  );
});

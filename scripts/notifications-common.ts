export type SnapshotNotificationChannel = "daylight" | "starlight";

const MAX_FEED_BYTES = 256 * 1024;
const SNAPSHOT_MACHINE_VERSION =
  /^((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))-(daylight|starlight)\.([1-9][0-9]*)$/u;
const GECKO_VERSION =
  /^(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){1,2}(?:b[1-9][0-9]*)?$/u;

export function isSnapshotNotificationChannel(
  value: unknown,
): value is SnapshotNotificationChannel {
  return value === "daylight" || value === "starlight";
}

export function notificationFeedPath(channel: string): string {
  if (channel === "stable") return "notifications/v1/notifications.json";
  if (isSnapshotNotificationChannel(channel)) {
    return `notifications/v2/${channel}/notifications.json`;
  }
  throw new Error(
    "notification feed channel must be stable, daylight or starlight",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function validDate(value: string): boolean {
  const isoWithOffset =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
  return isoWithOffset.test(value) && Number.isFinite(Date.parse(value));
}

function validActionUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol === "https:") {
      return url.hostname === "floorp.app" ||
        url.hostname.endsWith(".floorp.app");
    }
    return url.protocol === "about:" &&
      ["hub", "preferences"].some((page) =>
        value === `about:${page}` || value.startsWith(`about:${page}#`) ||
        value.startsWith(`about:${page}?`)
      );
  } catch {
    return false;
  }
}

function validateStringArray(
  value: unknown,
  path: string,
): void {
  if (!Array.isArray(value)) {
    throw new Error(`${path} must be an array of non-empty strings`);
  }
  for (const [index, item] of value.entries()) {
    if (typeof item !== "string" || item.length === 0) {
      throw new Error(`${path}[${index}] must be a non-empty string`);
    }
  }
}

function validatePrefCondition(value: unknown, path: string): void {
  if (!isRecord(value)) throw new Error(`${path} must be an object`);
  if (typeof value.name !== "string" || !value.name) {
    throw new Error(`${path}.name is required`);
  }
  if (
    typeof value.type !== "string" ||
    !["bool", "int", "string"].includes(value.type)
  ) {
    throw new Error(`${path}.type is invalid`);
  }
  if (
    typeof value.op !== "string" ||
    !["eq", "ne", "in", "contains", "gt", "gte", "lt", "lte"].includes(
      value.op,
    )
  ) throw new Error(`${path}.op is invalid`);
  const matchesDeclaredType = (item: unknown): boolean => {
    switch (value.type) {
      case "bool":
        return typeof item === "boolean";
      case "int":
        return typeof item === "number" && Number.isInteger(item);
      case "string":
        return typeof item === "string";
    }
    return false;
  };
  const operand = value.value;
  if (
    value.op === "in"
      ? !Array.isArray(operand) || !operand.every(matchesDeclaredType)
      : !matchesDeclaredType(operand)
  ) throw new Error(`${path}.value must match the declared type and operator`);
  if (
    (["gt", "gte", "lt", "lte"].includes(value.op) && value.type !== "int") ||
    (value.op === "contains" && value.type !== "string")
  ) throw new Error(`${path}.op is incompatible with the declared type`);
}

function readSnapshotBound(
  value: string,
  channel: SnapshotNotificationChannel,
  path: string,
) {
  const match = SNAPSHOT_MACHINE_VERSION.exec(value);
  if (
    match?.[0] !== value || match[2] !== channel ||
    (channel === "starlight" && match[1] !== "0.1.0")
  ) {
    throw new Error(`${path} must be a canonical ${channel} machine version`);
  }
  return { base: match[1].split("."), sequence: match[3] };
}

function compareDecimal(left: string, right: string): number {
  if (left.length !== right.length) return left.length - right.length;
  return left === right ? 0 : left < right ? -1 : 1;
}

function validateSnapshotRange(
  key: "appVersion" | "firefoxVersion",
  min: string | undefined,
  max: string | undefined,
  channel: SnapshotNotificationChannel,
  path: string,
): void {
  if (key === "firefoxVersion") {
    for (const [bound, version] of [["min", min], ["max", max]] as const) {
      if (
        version !== undefined && GECKO_VERSION.exec(version)?.[0] !== version
      ) {
        throw new Error(`${path}.${bound} must be a Gecko version`);
      }
    }
    return;
  }
  const lower = min === undefined
    ? undefined
    : readSnapshotBound(min, channel, `${path}.min`);
  const upper = max === undefined
    ? undefined
    : readSnapshotBound(max, channel, `${path}.max`);
  if (!lower || !upper) return;

  // Match Floorp's snapshot comparator. Increasing the base still requires a
  // newer sequence, and neither dimension may go backwards.
  const baseOrder =
    lower.base.map((part, index) => compareDecimal(part, upper.base[index]))
      .find((order) => order !== 0) ?? 0;
  const sequenceOrder = compareDecimal(lower.sequence, upper.sequence);
  if (
    baseOrder > 0 || sequenceOrder > 0 ||
    (baseOrder !== 0 && sequenceOrder === 0)
  ) {
    throw new Error(
      `${path} bounds are backwards in base or snapshot sequence`,
    );
  }
}

function validateTargeting(
  value: unknown,
  path: string,
  channel?: SnapshotNotificationChannel,
): void {
  if (!isRecord(value)) throw new Error(`${path} must be an object`);
  for (const key of ["os", "locales", "designInterfaces"]) {
    if (value[key] !== undefined) {
      validateStringArray(value[key], `${path}.${key}`);
    }
  }
  for (const key of ["appVersion", "firefoxVersion"] as const) {
    const range = value[key];
    if (range !== undefined) {
      if (!isRecord(range)) throw new Error(`${path}.${key} must be an object`);
      if (!optionalString(range.min) || !optionalString(range.max)) {
        throw new Error(`${path}.${key} bounds must be strings`);
      }
      if (channel !== undefined) {
        validateSnapshotRange(
          key,
          range.min,
          range.max,
          channel,
          `${path}.${key}`,
        );
      }
    }
  }
  if (
    value.protonCustomThemes !== undefined &&
    typeof value.protonCustomThemes !== "boolean"
  ) throw new Error(`${path}.protonCustomThemes must be boolean`);
  if (value.prefs !== undefined) {
    if (!Array.isArray(value.prefs)) {
      throw new Error(`${path}.prefs must be an array`);
    }
    value.prefs.forEach((condition, index) =>
      validatePrefCondition(condition, `${path}.prefs[${index}]`)
    );
  }
}

function validateContent(value: unknown, path: string): void {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new Error(`${path} must have at least one locale`);
  }
  for (const [locale, localized] of Object.entries(value)) {
    if (!isRecord(localized)) {
      throw new Error(`${path}.${locale} must be an object`);
    }
    if (
      typeof localized.message !== "string" || localized.message.length < 10 ||
      localized.message.length > 500
    ) {
      throw new Error(`${path}.${locale}.message must be 10..500 characters`);
    }
    if (localized.buttons !== undefined) {
      if (!Array.isArray(localized.buttons) || localized.buttons.length > 2) {
        throw new Error(
          `${path}.${locale}.buttons must contain at most 2 buttons`,
        );
      }
      for (const [index, button] of localized.buttons.entries()) {
        const buttonPath = `${path}.${locale}.buttons[${index}]`;
        if (!isRecord(button)) {
          throw new Error(`${buttonPath} must be an object`);
        }
        if (
          typeof button.id !== "string" ||
          !/^[a-z0-9._-]{1,64}$/i.test(button.id)
        ) throw new Error(`${buttonPath}.id is invalid`);
        if (
          typeof button.label !== "string" || button.label.length === 0 ||
          button.label.length > 80
        ) throw new Error(`${buttonPath}.label is invalid`);
        if (!isRecord(button.action)) {
          throw new Error(`${buttonPath}.action must be an object`);
        }
        if (button.action.type !== "openUrl") {
          throw new Error(`${buttonPath}.action.type is unsupported`);
        }
        if (
          typeof button.action.url !== "string" ||
          !validActionUrl(button.action.url)
        ) throw new Error(`${buttonPath}.action.url is invalid`);
      }
    }
  }
}

export function validateNotificationFeed(value: unknown): void {
  if (!isRecord(value)) throw new Error("feed must be an object");
  if (value.schemaVersion !== 1) {
    throw new Error("feed schemaVersion must be 1");
  }
  validateFeedContents(value);
}

export function validateSnapshotNotificationFeed(
  value: unknown,
  channel: SnapshotNotificationChannel,
): void {
  if (!isSnapshotNotificationChannel(channel)) {
    throw new Error("invalid snapshot notification channel");
  }
  if (!isRecord(value)) throw new Error("feed must be an object");
  if (value.schemaVersion !== 2) {
    throw new Error("snapshot feed schemaVersion must be 2");
  }
  if (value.channel !== channel) {
    throw new Error("snapshot feed channel differs from the requested channel");
  }
  validateFeedContents(value, channel);
}

function validateFeedContents(
  value: Record<string, unknown>,
  channel?: SnapshotNotificationChannel,
): void {
  if (typeof value.generatedAt !== "string" || !validDate(value.generatedAt)) {
    throw new Error("generatedAt must be a valid date");
  }
  if (!Array.isArray(value.notifications)) {
    throw new Error("notifications must be an array");
  }
  const ids = new Set<string>();
  for (const [index, notification] of value.notifications.entries()) {
    const path = `notifications[${index}]`;
    if (!isRecord(notification)) throw new Error(`${path} must be an object`);
    if (
      typeof notification.id !== "string" ||
      !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(notification.id)
    ) throw new Error(`${path}.id is invalid`);
    if (ids.has(notification.id)) throw new Error(`${path}.id is duplicated`);
    ids.add(notification.id);
    if (
      !Number.isSafeInteger(notification.revision) ||
      (notification.revision as number) < 1
    ) throw new Error(`${path}.revision must be a positive integer`);
    if (
      typeof notification.priority !== "string" ||
      !["info", "warning", "critical"].includes(notification.priority)
    ) throw new Error(`${path}.priority is invalid`);
    if (
      !optionalString(notification.startAt) ||
      (notification.startAt !== undefined && !validDate(notification.startAt))
    ) throw new Error(`${path}.startAt is invalid`);
    if (
      !optionalString(notification.endAt) ||
      (notification.endAt !== undefined && !validDate(notification.endAt))
    ) throw new Error(`${path}.endAt is invalid`);
    if (
      typeof notification.startAt === "string" &&
      typeof notification.endAt === "string" &&
      new Date(notification.startAt) >= new Date(notification.endAt)
    ) throw new Error(`${path} endAt must be after startAt`);
    if (notification.targeting !== undefined) {
      validateTargeting(notification.targeting, `${path}.targeting`, channel);
    }
    if (notification.frequency !== undefined) {
      if (!isRecord(notification.frequency)) {
        throw new Error(`${path}.frequency must be an object`);
      }
      if (
        notification.frequency.once !== undefined &&
        typeof notification.frequency.once !== "boolean"
      ) throw new Error(`${path}.frequency.once must be boolean`);
      for (const key of ["maxImpressions", "cooldownHours"]) {
        const numberValue = notification.frequency[key];
        if (
          numberValue !== undefined &&
          (typeof numberValue !== "number" || !Number.isFinite(numberValue) ||
            numberValue < 0)
        ) {
          throw new Error(
            `${path}.frequency.${key} must be a finite non-negative number`,
          );
        }
      }
    }
    validateContent(notification.content, `${path}.content`);
  }
}

/** Validate authored bytes without reading, writing or discovering feed paths. */
export function validateNotificationPayload(
  payload: Uint8Array,
  channel = "stable",
): {
  path: string;
} {
  const path = notificationFeedPath(channel);
  if (payload.byteLength > MAX_FEED_BYTES) {
    throw new Error("notification feed exceeds the browser's 256 KiB limit");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: channel !== "stable" }).decode(
      payload,
    );
  } catch (error) {
    throw new Error("notification payload must be valid UTF-8", {
      cause: error,
    });
  }
  const value: unknown = JSON.parse(text);
  if (isSnapshotNotificationChannel(channel)) {
    validateSnapshotNotificationFeed(value, channel);
  } else validateNotificationFeed(value);
  return { path };
}

import {
  notificationFeedPath,
  validateNotificationPayload,
} from "./notifications-common.ts";

function argValue(name: string): string | undefined {
  const index = Deno.args.indexOf(name);
  return index >= 0 ? Deno.args[index + 1] : undefined;
}

const channelIndex = Deno.args.indexOf("--channel");
const channel = channelIndex < 0 ? "stable" : Deno.args[channelIndex + 1];
if (!channel) {
  throw new Error("--channel requires stable, daylight or starlight");
}
const canonicalPath = notificationFeedPath(channel);
const payloadPath = argValue("--payload") ?? canonicalPath;
const payload = await Deno.readFile(payloadPath);
const { path } = validateNotificationPayload(payload, channel);
console.log(
  channel === "stable"
    ? `validated ${payloadPath}`
    : `validated ${payloadPath} for ${path}`,
);

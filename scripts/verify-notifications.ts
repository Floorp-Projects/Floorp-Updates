import { validateNotificationFeed } from "./notifications-common.ts";

function argValue(name: string): string | undefined {
  const index = Deno.args.indexOf(name);
  return index >= 0 ? Deno.args[index + 1] : undefined;
}

const payloadPath = argValue("--payload") ??
  "notifications/v1/notifications.json";
const payloadText = await Deno.readTextFile(payloadPath);
validateNotificationFeed(JSON.parse(payloadText));
console.log(`validated ${payloadPath}`);

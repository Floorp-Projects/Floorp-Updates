import { validateNotificationFeed } from "./notifications-common.ts";

function argValue(name: string): string | undefined {
  const index = Deno.args.indexOf(name);
  return index >= 0 ? Deno.args[index + 1] : undefined;
}

const payloadPath = argValue("--payload") ??
  "notifications/v1/notifications.json";
const payload = await Deno.readFile(payloadPath);
if (payload.byteLength > 256 * 1024) {
  throw new Error("notification feed exceeds the browser's 256 KiB limit");
}
validateNotificationFeed(JSON.parse(new TextDecoder().decode(payload)));
console.log(`validated ${payloadPath}`);

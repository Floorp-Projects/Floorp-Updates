import {
  advancePublication,
  parsePublicationState,
  placePublicationHold,
} from "./channel-publication-state.ts";

async function main(args: string[]) {
  const [operation, stateFile, requestFile] = args;
  if (
    args.length !== 3 || (operation !== "advance" && operation !== "hold")
  ) {
    throw new Error(
      "Usage: simulate-channel-publication.ts <advance|hold> <state.json> <request.json>",
    );
  }
  const [stateText, requestText] = await Promise.all([
    Deno.readTextFile(stateFile),
    Deno.readTextFile(requestFile),
  ]);
  const state = parsePublicationState(JSON.parse(stateText));
  const request: unknown = JSON.parse(requestText);
  const transition = operation === "advance"
    ? advancePublication(state, request)
    : placePublicationHold(state, request);
  console.log(JSON.stringify(transition));
}

if (import.meta.main) {
  try {
    await main(Deno.args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exitCode = 1;
  }
}

import { type ChordError, invalid } from "@earendil-works/pi-roam/v1";
import { roamPlugin } from "./plugin.ts";

export const messages = roamPlugin.messages({
  en: {
    refused: (why: string) => why,
  },
});

export function refusal(why: string): ChordError {
  return invalid("args", `choco-pi: ${why}`, { message: messages.message("refused", why) });
}

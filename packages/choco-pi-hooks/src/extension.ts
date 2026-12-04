import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { HooksRuntime, registerHookFlags } from "./hooks-runtime.ts";

export default function chocoPiHooks(pi: ExtensionAPI): void {
  registerHookFlags(pi);
  new HooksRuntime(pi).register();
}

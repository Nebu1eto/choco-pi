import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCodexConversion } from "./extension/register.ts";

export { replayCodexSessionStart } from "./extension/register.ts";

export default async function codexConversion(pi: ExtensionAPI): Promise<void> {
  await registerCodexConversion(pi);
}

export type {
  ApplyPatchPartialFailureDetails,
  ApplyPatchRenderCall,
  ApplyPatchRenderResult,
  ApplyPatchSuccessDetails,
  ApplyPatchToolDetails,
  ApplyPatchToolOptions,
  ExecutePatchResult,
} from "@choco-pi/code-mode/tools/apply-patch/tool";
export {
  createApplyPatchTool,
  isApplyPatchToolDetails,
  registerApplyPatchResultEvent,
} from "@choco-pi/code-mode/tools/apply-patch/tool";
export { getCodexSkillPaths } from "./adapter/prompt/skills.ts";
export {
  mergeAdapterTools,
  restoreTools,
  stripAdapterTools,
} from "./adapter/activation/tool-list.ts";

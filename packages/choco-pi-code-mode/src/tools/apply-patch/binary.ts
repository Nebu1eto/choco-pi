import { getBundledToolBinaryPath } from "../native/binary.ts";

export function getBundledApplyPatchBinaryPath(customDir?: string): string | undefined {
  return getBundledToolBinaryPath("apply_patch", {}, customDir);
}

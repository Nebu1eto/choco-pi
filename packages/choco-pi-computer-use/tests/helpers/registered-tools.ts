import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions, type ToolDefinition } from "@earendil-works/pi-coding-agent";

const EXTENSION_PATH = fileURLToPath(new URL("../../extensions/computer-use.ts", import.meta.url));

export async function withRegisteredTools<Result>(
  use: (tools: ToolDefinition[]) => Result | Promise<Result>,
): Promise<Result> {
  const scratch = await mkdtemp(path.join(os.tmpdir(), "computer-use-load-"));
  try {
    const loaded = await discoverAndLoadExtensions([EXTENSION_PATH], scratch, scratch);
    if (loaded.errors.length > 0) {
      throw new Error(`computer-use failed to load: ${JSON.stringify(loaded.errors)}`);
    }
    const tools = loaded.extensions.flatMap((extension) =>
      [...extension.tools.values()].map((tool) => tool.definition),
    );
    return await use(tools);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

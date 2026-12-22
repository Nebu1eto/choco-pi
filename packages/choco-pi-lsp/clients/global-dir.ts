import * as os from "node:os";
import * as path from "node:path";

export function getGlobalPiLensDir(): string {
  const override = process.env.CHOCO_PI_LSP_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".choco-pi-lsp");
}

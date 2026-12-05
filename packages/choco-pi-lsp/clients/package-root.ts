import * as path from "node:path";
import { fileURLToPath } from "node:url";

const LSP_PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function isInsideLspPackage(modulePath: string): boolean {
  const relative = path.relative(LSP_PACKAGE_ROOT, modulePath);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function getPackageRoot(importMetaUrl: string): string {
  const modulePath = fileURLToPath(importMetaUrl);
  if (!isInsideLspPackage(modulePath)) {
    throw new Error(`getPackageRoot: ${modulePath} is outside the choco-pi-lsp package`);
  }
  return LSP_PACKAGE_ROOT;
}

export function resolvePackagePath(importMetaUrl: string, ...segments: string[]): string {
  return path.join(getPackageRoot(importMetaUrl), ...segments);
}

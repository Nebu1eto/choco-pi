import { type ToolDefinition } from "./tool-catalog.ts";
type DownloadAsset = { name: string; browser_download_url: string };

const ASSET_SIDECAR_SUFFIXES = [
  ".asc",
  ".sig",
  ".minisig",
  ".pem",
  ".cert",
  ".sbom",
  ".sha256",
  ".sha256sum",
  ".md5",
];

function isAssetSidecar(name: string): boolean {
  const lower = name.toLowerCase();
  return ASSET_SIDECAR_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function pickReleaseAsset<T extends { name: string }>(
  assets: T[],
  assetSubstring: string,
): T | undefined {
  return (
    assets.find((a) => a.name === assetSubstring) ??
    assets.find((a) => a.name.includes(assetSubstring) && !isAssetSidecar(a.name))
  );
}

export function deriveHashiCorpReleaseAsset(
  tool: ToolDefinition,
  tagName: string | undefined,
  assetSubstring: string,
): DownloadAsset | undefined {
  const product = tool.github?.hashiCorpReleaseProduct;
  if (!product || !tagName) return undefined;

  const version = tagName.replace(/^v/, "").trim();
  if (!version) return undefined;

  const assetName = `${product}_${version}_${assetSubstring}`;
  return {
    name: assetName,
    browser_download_url: `https://releases.hashicorp.com/${product}/${version}/${assetName}`,
  };
}

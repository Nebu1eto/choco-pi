import {
  isObjectRecord,
  isString,
  type LspBoundaryValue,
  type LspDictionaryValue,
} from "./runtime-guards.ts";

/** A parsed package.json object whose fields are read through the typed accessors below. */
export interface PackageManifest {
  readonly [field: string]: LspDictionaryValue;
}

export function parsePackageManifest(contents: string): PackageManifest | undefined {
  const parsed: LspBoundaryValue = JSON.parse(contents);
  return isObjectRecord(parsed) ? parsed : undefined;
}

export function manifestRecordField(
  manifest: PackageManifest | undefined,
  field: string,
): PackageManifest | undefined {
  const value = manifest?.[field];
  return isObjectRecord(value) ? value : undefined;
}

export function manifestStringField(
  manifest: PackageManifest | undefined,
  field: string,
): string | undefined {
  const value = manifest?.[field];
  return isString(value) ? value : undefined;
}

export function manifestRecordKeys(manifest: PackageManifest | undefined, field: string): string[] {
  return Object.keys(manifestRecordField(manifest, field) ?? {});
}

export function manifestDependencyValue(
  manifest: PackageManifest | undefined,
  dependencyName: string,
  fields: readonly string[] = ["dependencies", "devDependencies"],
): LspDictionaryValue {
  for (const field of fields) {
    const value = manifestRecordField(manifest, field)?.[dependencyName];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

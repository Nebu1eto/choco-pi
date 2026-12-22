import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { compile, map, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import {
  PI_SDK_RANGE,
  isSupportedPiVersion,
} from "../profile/skills/check/scripts/check-harness.ts";
import { parseJsonAs } from "./helpers/runtime-load.ts";

const PackageManifestSchema = obj(
  {
    dependencies: opt(map(str())),
    devDependencies: opt(map(str())),
    peerDependencies: opt(map(str())),
    optionalDependencies: opt(map(str())),
  },
  { open: true },
);
const PackageManifest = compile(PackageManifestSchema);
type Manifest = Static<typeof PackageManifestSchema>;

const ROOT = new URL("../", import.meta.url);
const RANGE = "~1.11.0";
const SDK_NAMES = ["pi-ai", "pi-agent-core", "pi-coding-agent", "pi-schema", "pi-tui"];
const PACKAGE_PATHS = [
  "",
  ...(await readdir(new URL("packages/", ROOT), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => `packages/${entry.name}/`),
];

function sdkKey(name: string): string {
  return `@earendil-works/${name}`;
}

function assertDeclaredSdkUsesRange(path: string, manifest: Manifest): void {
  const sections = [
    manifest.dependencies,
    manifest.devDependencies,
    manifest.peerDependencies,
    manifest.optionalDependencies,
  ];
  for (const section of sections) {
    for (const name of SDK_NAMES) {
      const version = section?.[sdkKey(name)];
      if (version !== undefined) assert.equal(version, RANGE, `${path}${name}`);
    }
  }
}

function assertRootDeclaresEverySdk(manifest: Manifest): void {
  for (const name of SDK_NAMES) {
    const declared =
      manifest.dependencies?.[sdkKey(name)] ?? manifest.devDependencies?.[sdkKey(name)];
    assert.equal(declared, RANGE, name);
  }
  for (const name of ["pi-coding-agent", "pi-schema"]) {
    assert.equal(manifest.dependencies?.[sdkKey(name)], RANGE, `runtime ${name}`);
  }
}

test("every direct Pi SDK contract declares the harness patch range", async () => {
  assert.equal(PI_SDK_RANGE, RANGE, "readiness range");
  for (const path of PACKAGE_PATHS) {
    const manifest = parseJsonAs(
      PackageManifest,
      await readFile(new URL(`${path}package.json`, ROOT), "utf8"),
    );
    assertDeclaredSdkUsesRange(path, manifest);
    if (path === "") assertRootDeclaresEverySdk(manifest);
  }
});

test("every frozen lock resolves only supported SDK releases", async () => {
  for (const path of PACKAGE_PATHS) {
    const lockPath = new URL(`${path}pnpm-lock.yaml`, ROOT);
    const entries = await readdir(new URL(path || ".", ROOT));
    if (!entries.includes("pnpm-lock.yaml")) continue;
    const lock = await readFile(lockPath, "utf8");
    const references = [
      ...lock.matchAll(
        /@earendil-works\/(?:pi-ai|pi-agent-core|pi-codemode|pi-coding-agent|pi-mcp|pi-tui|pi-telemetry|chord)@([^\s'"():]+)/g,
      ),
    ];
    const manifest = parseJsonAs(
      PackageManifest,
      await readFile(new URL(`${path}package.json`, ROOT), "utf8"),
    );
    const declaresSdk = [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.peerDependencies,
      manifest.optionalDependencies,
    ].some((section) =>
      Object.keys(section ?? {}).some((name) => name.startsWith("@earendil-works/")),
    );
    if (declaresSdk) assert.ok(references.length > 0, `${path} must lock the SDK`);
    for (const reference of references) {
      assert.ok(isSupportedPiVersion(reference[1] ?? ""), `${path}${reference[0]}`);
    }
    for (const declaration of lock.matchAll(
      /'@earendil-works\/(?:pi-ai|pi-agent-core|pi-coding-agent|pi-schema|pi-tui)':\n\s+specifier: ([^\n]+)\n\s+version: ([^\s(]+)/g,
    )) {
      assert.equal(declaration[1], RANGE, `${path} importer specifier`);
      assert.ok(isSupportedPiVersion(declaration[2] ?? ""), `${path} importer resolution`);
    }
  }
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { arr, compile, obj, str } from "@earendil-works/pi-schema";
import { LENS_FLAGS } from "../clients/lsp-flag-registry.ts";
import type { LspBoundaryValue } from "../clients/runtime-guards.ts";
import type { RuntimeGuard } from "../tools/runtime-values.ts";

interface RegistrationManifest {
  flags: Array<{ name: string }>;
}

const isRegistrationManifest: RuntimeGuard<RegistrationManifest> = compile(
  obj({ flags: arr(obj({ name: str() }, { open: true })) }, { open: true }),
).check;

test("registration manifest and LENS_FLAGS contain the same flag names", async () => {
  const contents = await readFile(
    new URL("../registration-manifest.json", import.meta.url),
    "utf-8",
  );
  const manifest: LspBoundaryValue = JSON.parse(contents);
  assert.ok(isRegistrationManifest(manifest), "registration manifest has a flags array");
  const registryNames = LENS_FLAGS.map((flag) => flag.name).sort();
  const manifestNames = manifest.flags.map((flag) => flag.name).sort();

  assert.deepEqual(manifestNames, registryNames);
});

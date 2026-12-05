import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { resolveHostPathVariantsAsync } from "../clients/path-utils.ts";

const scratch = await mkdtemp(path.join(tmpdir(), "path-utils-async-"));
after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

test("async host path variants resolve a narrow no-break space screenshot name", async () => {
  const onDisk = path.join(scratch, "Screenshot 10.00.00\u202FAM.png");
  await writeFile(onDisk, "");
  const requested = path.join(scratch, "Screenshot 10.00.00 AM.png");

  const resolved = await resolveHostPathVariantsAsync(requested);

  assert.deepEqual(resolved, {
    path: onDisk,
    variant: "narrow-nbsp",
    unresolved: false,
    triedVariants: ["narrow-nbsp"],
  });
});

test("async host path variants report every tried variant for a missing path", async () => {
  const requested = path.join(scratch, "it's 9.00 PM.txt");

  const resolved = await resolveHostPathVariantsAsync(requested);

  assert.equal(resolved.unresolved, true);
  assert.equal(resolved.path, requested);
  assert.deepEqual(resolved.triedVariants, ["narrow-nbsp", "curly-quote", "nfd-curly-quote"]);
});

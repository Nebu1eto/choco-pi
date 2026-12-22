import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { resolveHostToolPath, resolveHostToolPathVariantsAsync } from "../clients/path-utils.ts";

const scratch = await mkdtemp(path.join(tmpdir(), "path-utils-async-"));
after(async () => {
  await rm(scratch, { recursive: true, force: true });
});

test("async host path variants resolve a narrow no-break space screenshot name", async () => {
  const onDisk = path.join(scratch, "Screenshot 10.00.00\u202FAM.png");
  await writeFile(onDisk, "");
  const requested = path.join(scratch, "Screenshot 10.00.00 AM.png");

  const resolved = await resolveHostToolPathVariantsAsync(requested, scratch);

  assert.deepEqual(resolved, {
    path: onDisk,
    variant: "narrow-nbsp",
    unresolved: false,
    triedVariants: ["narrow-nbsp"],
  });
});

test("async host path variants report each distinct tried variant for a missing path", async () => {
  const requested = path.join(scratch, "it's 9.00 PM.txt");

  const resolved = await resolveHostToolPathVariantsAsync(requested, scratch);

  assert.equal(resolved.unresolved, true);
  assert.equal(resolved.path, requested);
  assert.deepEqual(resolved.triedVariants, ["narrow-nbsp", "curly-quote"]);
});

test("host tool paths keep a leading @ like pi's built-in file tools", async () => {
  await mkdir(path.join(scratch, "@types"), { recursive: true });
  const onDisk = path.join(scratch, "@types/global.d.ts");
  await writeFile(onDisk, "");

  assert.equal(resolveHostToolPath("@types/global.d.ts", scratch), onDisk);
  assert.deepEqual(await resolveHostToolPathVariantsAsync("@types/global.d.ts", scratch), {
    path: onDisk,
    unresolved: false,
    triedVariants: [],
  });
});

test("a name that really holds a Unicode space resolves as written first", async () => {
  const ideographic = path.join(scratch, "report\u3000final.ts");
  const plain = path.join(scratch, "report final.ts");
  await writeFile(ideographic, "");
  await writeFile(plain, "");

  assert.equal(resolveHostToolPath("report\u3000final.ts", scratch), ideographic);
  assert.deepEqual(await resolveHostToolPathVariantsAsync("report\u3000final.ts", scratch), {
    path: ideographic,
    unresolved: false,
    triedVariants: [],
  });
});

test("Unicode spaces fall back to plain spaces only after the written spelling misses", async () => {
  const plain = path.join(scratch, "notes draft.ts");
  await writeFile(plain, "");

  const resolved = await resolveHostToolPathVariantsAsync("notes\u00A0draft.ts", scratch);

  assert.deepEqual(resolved, {
    path: plain,
    variant: "plain-space",
    unresolved: false,
    triedVariants: ["plain-space"],
  });
});

test("variants change only the given spelling, never the base directory", async () => {
  const base = path.join(scratch, "caf\u00E9's");
  await mkdir(base, { recursive: true });
  const tried: string[] = [];

  const resolved = await resolveHostToolPathVariantsAsync("missing.ts", base, (candidate) => {
    tried.push(candidate);
    return Promise.resolve(false);
  });

  assert.deepEqual(tried, [path.join(base, "missing.ts")]);
  assert.deepEqual(resolved, {
    path: path.join(base, "missing.ts"),
    unresolved: true,
    triedVariants: [],
  });
});

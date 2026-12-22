import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { getProjectDataDirAsync } from "../clients/file-utils.ts";

async function dataDirNames(projects: readonly string[]): Promise<string[]> {
  const previous = process.env.PILENS_DATA_DIR;
  process.env.PILENS_DATA_DIR = path.resolve("/scratch-data");
  try {
    const names: string[] = [];
    for (const project of projects)
      names.push(path.basename(await getProjectDataDirAsync(project)));
    return names;
  } finally {
    if (previous === undefined) delete process.env.PILENS_DATA_DIR;
    else process.env.PILENS_DATA_DIR = previous;
  }
}

test("projects whose paths flatten to the same text get different data directories", async () => {
  const [nested, dashed] = await dataDirNames(["/w/app/web", "/w/app-web"]);
  assert.match(nested ?? "", /^w-app-web-[0-9a-f]{12}$/);
  assert.match(dashed ?? "", /^w-app-web-[0-9a-f]{12}$/);
  assert.notEqual(nested, dashed);
});

test("a path without ASCII letters gets a stable directory of its own", async () => {
  const [first, again, other] = await dataDirNames(["/프로젝트", "/프로젝트", "/작업"]);
  assert.match(first ?? "", /^project-[0-9a-f]{12}$/);
  assert.equal(first, again);
  assert.notEqual(first, other);
});

test("a very long project path stays within file name limits and keeps its identity", async () => {
  const deep = `/${Array.from({ length: 60 }, () => "segment").join("/")}`;
  const [first, second] = await dataDirNames([`${deep}/a`, `${deep}/b`]);
  assert.ok((first ?? "").length <= 140);
  assert.notEqual(first, second);
});

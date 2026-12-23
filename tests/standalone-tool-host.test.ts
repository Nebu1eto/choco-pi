import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HOST = fileURLToPath(new URL("../scripts/standalone/tool-host.ts", import.meta.url));

test("the tool host reads code, refuses to change it, and ends with its input", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "tool-host-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(path.join(folder, "calc.ts"), "export const add = (a: number) => a;\n");
  const host = spawn(process.execPath, [HOST, "--group", "code"], {
    cwd: folder,
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(folder, "agent") },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => host.kill());
  const exited = once(host, "exit");
  const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
  const next = async (): Promise<string> => {
    const line = await lines.next();
    assert.ok(line.done !== true, "the tool host ended early");
    return line.value;
  };
  const call = async (tool: string, input: string): Promise<string> => {
    host.stdin.write(`{"type":"call","id":"1","tool":"${tool}","arguments":${input}}\n`);
    return next();
  };
  assert.match(await next(), /"type":"ready","protocol":1,"tools":\[.*"symbol_search"/);
  const source = await call("read_symbol", '{"path":"calc.ts","symbol":"add"}');
  assert.match(source, /a: number/);
  assert.match(source, /"is_error":false/);
  const rename = await call("lsp_navigation", '{"operation":"rename","path":"calc.ts"}');
  assert.match(rename, /rename is not offered here","is_error":true/);
  assert.match(await call("write", '{"path":"x","content":"x"}'), /no tool named write/);
  host.stdin.end();
  assert.deepEqual(await exited, [0, null]);
});

test("the web group offers only choco-pi's web tools", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "tool-host-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const host = spawn(process.execPath, [HOST, "--group", "web"], {
    cwd: folder,
    env: { ...process.env, PI_CODING_AGENT_DIR: path.join(folder, "agent") },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => host.kill());
  const exited = once(host, "exit");
  const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
  assert.match(
    String((await lines.next()).value),
    /"tools":\["web_search","source_check","fetch_content","get_search_content"\]/,
  );
  host.stdin.end();
  assert.deepEqual(await exited, [0, null]);
});

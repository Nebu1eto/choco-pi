import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createHttpClient } from "../figma/common/http-client.ts";
import { FigmaClient } from "../figma/src/figma-client.ts";

const TIMEOUT_MS = 100;
const SERVER_GIVES_UP_MS = 1_500;

test("a response body that stalls times out and lets the next Figma request run", async (t) => {
  const previousToken = process.env.FIGMA_TOKEN;
  process.env.FIGMA_TOKEN = "fixture-token";
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url?.includes("stalled")) {
      response.write('{"name":');
      setTimeout(() => response.destroy(), SERVER_GIVES_UP_MS).unref();
      return;
    }
    response.end('{"name":"ready"}');
  });
  t.after(() => {
    if (previousToken === undefined) delete process.env.FIGMA_TOKEN;
    else process.env.FIGMA_TOKEN = previousToken;
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address instanceof Object);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const timedOut = { message: `Request timed out after ${TIMEOUT_MS}ms` };

  const client = new FigmaClient({ baseUrl, timeoutMs: TIMEOUT_MS });
  const stalled = client.getFile("stalled");
  const next = client.getFile("ready");
  await assert.rejects(stalled, timedOut);
  assert.deepEqual(await next, { name: "ready" });

  const http = createHttpClient({ timeoutMs: TIMEOUT_MS });
  await assert.rejects(http.download(`${baseUrl}/stalled.png`), timedOut);
});

test("a slow body outlives the limit while data arrives, and still honours stalls and aborts", async (t) => {
  const timeoutMs = 500;
  const chunkCount = 8;
  let closedEarly = 0;
  const server = createServer((request, response) => {
    response.on("close", () => {
      if (!response.writableFinished) closedEarly += 1;
    });
    const stalls = request.url !== "/moving.png";
    let sent = 0;
    response.writeHead(200, { "content-type": "image/png" });
    const timer = setInterval(() => {
      sent += 1;
      response.write("x");
      if (stalls && sent === 2) clearInterval(timer);
      if (sent < chunkCount) return;
      clearInterval(timer);
      response.end();
    }, 100);
    response.on("close", () => {
      clearInterval(timer);
    });
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address instanceof Object);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const http = createHttpClient({ timeoutMs });

  assert.equal((await http.download(`${baseUrl}/moving.png`)).byteLength, chunkCount);
  await assert.rejects(http.download(`${baseUrl}/stalled.png`), {
    message: `Request timed out after ${timeoutMs}ms`,
  });

  const caller = new AbortController();
  const aborted = http.download(`${baseUrl}/aborted.png`, { signal: caller.signal });
  setTimeout(() => {
    caller.abort(new Error("caller stopped"));
  }, 250);
  await assert.rejects(aborted, { message: "caller stopped" });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(closedEarly, 2);
});

import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import type { ProxyEnvironment } from "@choco-pi/shared/proxy-env";
import { isString } from "@choco-pi/shared/value-guards";
import {
  downloadAsset,
  loadProxyResolver,
  resolveDownloadProxy,
} from "../src/tools/code-mode/install-host.ts";

const ASSET_URL = "https://github.com/owner/repo/releases/download/v1/host";

test("download proxy honors npm_config proxy aliases with proxy-from-env 1 precedence", async () => {
  const getProxyForUrl = await loadProxyResolver();
  assert.equal(
    resolveDownloadProxy(getProxyForUrl, ASSET_URL, {
      npm_config_https_proxy: "http://npm-https:1",
      HTTPS_PROXY: "http://standard-https:2",
    }),
    "http://npm-https:1",
  );
  assert.equal(
    resolveDownloadProxy(getProxyForUrl, ASSET_URL, { npm_config_proxy: "http://npm-any:3" }),
    "http://npm-any:3",
  );
  assert.equal(
    resolveDownloadProxy(getProxyForUrl, ASSET_URL, {
      HTTPS_PROXY: "http://standard-https:2",
      npm_config_no_proxy: "github.com",
    }),
    undefined,
  );
  assert.equal(resolveDownloadProxy(getProxyForUrl, ASSET_URL, {}), undefined);
});

test("download proxy resolution restores process.env even when the resolver throws", () => {
  const originalEnv = process.env;
  const originalEntries = { ...process.env };
  assert.throws(() =>
    resolveDownloadProxy(
      () => {
        throw new Error("resolver failed");
      },
      ASSET_URL,
      { npm_config_https_proxy: "http://npm-https:1" },
    ),
  );
  assert.equal(process.env, originalEnv);
  assert.deepEqual({ ...process.env }, originalEntries);
});

async function loopbackProxy(
  t: TestContext,
  respond: (request: IncomingMessage, response: ServerResponse) => void,
) {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method ?? ""} ${request.url ?? ""}`);
    respond(request, response);
  });
  server.on("connect", (request: IncomingMessage, socket: Duplex) => {
    seen.push(`CONNECT ${request.url ?? ""}`);
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address !== null && !isString(address));
  return { url: `http://127.0.0.1:${address.port}`, port: address.port, seen };
}

function downloadOptions(
  env: ProxyEnvironment,
  getProxyForUrl: Awaited<ReturnType<typeof loadProxyResolver>>,
) {
  return { env, signal: AbortSignal.timeout(10_000), getProxyForUrl };
}

test("an asset download goes through a proxy configured only by an npm alias", async (t) => {
  const proxy = await loopbackProxy(t, (request, response) => {
    if (request.url === "http://releases.invalid/host") {
      response.writeHead(302, { location: "http://objects.invalid/blob" });
      response.end();
      return;
    }
    response.end("host-bytes");
  });
  const getProxyForUrl = await loadProxyResolver();

  const bytes = await downloadAsset(
    "http://releases.invalid/host",
    downloadOptions({ npm_config_proxy: proxy.url }, getProxyForUrl),
  );

  assert.equal(bytes.toString(), "host-bytes");
  assert.deepEqual(proxy.seen, [
    "GET http://releases.invalid/host",
    "GET http://objects.invalid/blob",
  ]);
});

test("an https asset download tunnels through the npm https proxy", async (t) => {
  const proxy = await loopbackProxy(t, (_request, response) => {
    response.end();
  });
  const getProxyForUrl = await loadProxyResolver();

  await assert.rejects(
    downloadAsset(
      "https://releases.invalid/host",
      downloadOptions({ npm_config_https_proxy: proxy.url }, getProxyForUrl),
    ),
    /tunnel/,
  );

  assert.deepEqual(proxy.seen, ["CONNECT releases.invalid:443"]);
});

test("an asset host listed in npm no_proxy is fetched directly", async (t) => {
  const proxy = await loopbackProxy(t, (_request, response) => {
    response.end("direct-bytes");
  });
  const getProxyForUrl = await loadProxyResolver();

  const bytes = await downloadAsset(
    `http://127.0.0.1:${proxy.port}/host`,
    downloadOptions(
      { HTTP_PROXY: "http://127.0.0.1:9", npm_config_no_proxy: "127.0.0.1" },
      getProxyForUrl,
    ),
  );

  assert.equal(bytes.toString(), "direct-bytes");
  assert.deepEqual(proxy.seen, ["GET /host"]);
});

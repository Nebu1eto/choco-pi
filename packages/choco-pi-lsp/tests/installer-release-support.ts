import { execFile } from "node:child_process";
import http from "node:http";
import https from "node:https";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { mock } from "node:test";
import { promisify } from "node:util";
import { compile, int, obj } from "@earendil-works/pi-schema";

const run = promisify(execFile);
const hasPort = compile(obj({ port: int() }, { open: true })).check;
type ResponseHandler = (response: http.IncomingMessage) => void;

export interface ReleaseServer {
  readonly requests: string[];
  serve(url: string, body: Buffer | string): void;
  reset(): void;
  close(): Promise<void>;
}

export async function startReleaseServer(): Promise<ReleaseServer> {
  const bodies = new Map<string, Buffer | string>();
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    const wanted = new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("url") ?? "";
    requests.push(wanted);
    const body = bodies.get(wanted);
    response.writeHead(body === undefined ? 404 : 200);
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!hasPort(address)) throw new Error("the release server has no TCP address");
  const origin = `http://127.0.0.1:${address.port}/`;
  const redirected = mock.method(
    https,
    "get",
    (url: string, _options: https.RequestOptions, onResponse: ResponseHandler) =>
      http.get(`${origin}?url=${encodeURIComponent(url)}`, onResponse),
  );
  return {
    requests,
    serve: (url, body) => void bodies.set(url, body),
    reset: () => {
      bodies.clear();
      requests.length = 0;
    },
    close: async () => {
      redirected.mock.restore();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function shellTool(output: string, exitCode = 0): string {
  return `#!/bin/sh\necho "${output}"\nexit ${exitCode}\n`;
}

export async function tarGz(
  scratch: string,
  files: Readonly<Record<string, string>>,
): Promise<Buffer> {
  const root = path.join(scratch, "archive-source");
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
  for (const [relative, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content, { mode: 0o755 });
  }
  const { stdout } = await run("tar", ["-czf", "-", ...(await readdir(root))], {
    cwd: root,
    encoding: "buffer",
  });
  return stdout;
}

export async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(
    () => [],
  );
  return entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
    .sort();
}

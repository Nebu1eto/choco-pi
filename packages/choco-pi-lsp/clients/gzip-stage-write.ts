import * as fs from "node:fs";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parentPort } from "node:worker_threads";
import { createGzip } from "node:zlib";
import { stagePathFor } from "./atomic-write-staging.ts";
import { compile, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import { finite, type LspBoundaryValue } from "./runtime-guards.ts";

export interface GzipStageWriteMetrics {
  rawBytes: number;
  gzBytes: number;
  serializeMs: number;
  writeMs: number;
}

export interface GzipStageWorkerRequest {
  id: number;
  generation: number;
  stagePath: string;
  data: unknown;
  testDelayMs?: number;
}

export const GZIP_STAGE_WORKER_REQUEST_FIELDS = {
  id: finite(),
  generation: finite(),
  stagePath: str(),
  data: unknown(),
  testDelayMs: opt(finite()),
};

export const isGzipStageWorkerRequest = compile(
  obj(GZIP_STAGE_WORKER_REQUEST_FIELDS, { open: true }),
).check;

export interface GzipStageWorkerResult {
  id: number;
  generation: number;
  stagePath: string;
  rawBytes?: number;
  gzBytes?: number;
  serializeMs?: number;
  writeMs?: number;
  error?: string;
}

export async function writeGzipStageFile(
  data: LspBoundaryValue,
  stagePath: string,
  testDelayMs?: number,
): Promise<GzipStageWriteMetrics> {
  const tmpPath = stagePathFor(stagePath);
  try {
    if (testDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, testDelayMs));
    }
    const serializeStarted = performance.now();
    const json = JSON.stringify(data);
    const serializeMs = performance.now() - serializeStarted;
    const rawBytes = Buffer.byteLength(json);

    const writeStarted = performance.now();
    await fs.promises.mkdir(path.dirname(stagePath), { recursive: true });
    const chunks = function* () {
      const chunkChars = 256 * 1024;
      for (let offset = 0; offset < json.length; offset += chunkChars) {
        yield json.slice(offset, offset + chunkChars);
      }
    };
    await pipeline(Readable.from(chunks()), createGzip(), fs.createWriteStream(tmpPath));
    await fs.promises.rename(tmpPath, stagePath);
    const writeMs = performance.now() - writeStarted;
    const gzBytes = (await fs.promises.stat(stagePath)).size;
    return { rawBytes, gzBytes, serializeMs, writeMs };
  } catch (err) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export function serveGzipStageWorker<Req extends GzipStageWorkerRequest>(
  isRequest: (value: LspBoundaryValue) => value is Req,
  buildBaseResult: (request: Req) => GzipStageWorkerResult,
): void {
  const port = parentPort;
  if (!port) {
    throw new Error("gzip stage persist worker requires a parent port");
  }
  port.on("message", (message: LspBoundaryValue) => {
    if (!isRequest(message)) {
      throw new TypeError("gzip stage persist worker received a malformed request");
    }
    const request = message;
    void (async () => {
      const result: GzipStageWorkerResult = {
        ...buildBaseResult(request),
      };
      try {
        const metrics = await writeGzipStageFile(
          request.data,
          request.stagePath,
          request.testDelayMs,
        );
        result.rawBytes = metrics.rawBytes;
        result.gzBytes = metrics.gzBytes;
        result.serializeMs = metrics.serializeMs;
        result.writeMs = metrics.writeMs;
      } catch (err) {
        result.error = err instanceof Error ? err.message : String(err);
      }
      port.postMessage(result);
    })();
  });
}

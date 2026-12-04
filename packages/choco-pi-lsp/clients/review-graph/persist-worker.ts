import { compile, obj, str } from "@earendil-works/pi-schema";
import {
  GZIP_STAGE_WORKER_REQUEST_FIELDS,
  type GzipStageWorkerRequest,
  type GzipStageWorkerResult,
  serveGzipStageWorker,
} from "../gzip-stage-write.ts";
import { finite } from "../runtime-guards.ts";

export interface ReviewGraphPersistWorkerRequest extends GzipStageWorkerRequest {
  cwd: string;
  elements: number;
}

export interface ReviewGraphPersistWorkerResult extends GzipStageWorkerResult {
  cwd: string;
  elements: number;
}

const isReviewGraphPersistWorkerRequest = compile(
  obj({ ...GZIP_STAGE_WORKER_REQUEST_FIELDS, cwd: str(), elements: finite() }, { open: true }),
).check;

serveGzipStageWorker(isReviewGraphPersistWorkerRequest, (request) => ({
  id: request.id,
  cwd: request.cwd,
  generation: request.generation,
  stagePath: request.stagePath,
  elements: request.elements,
}));

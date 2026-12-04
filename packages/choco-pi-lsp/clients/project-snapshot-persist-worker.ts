import {
  type GzipStageWorkerRequest,
  type GzipStageWorkerResult,
  isGzipStageWorkerRequest,
  serveGzipStageWorker,
} from "./gzip-stage-write.ts";

export type ProjectSnapshotPersistWorkerRequest = GzipStageWorkerRequest;
export type ProjectSnapshotPersistWorkerResult = GzipStageWorkerResult;

serveGzipStageWorker(isGzipStageWorkerRequest, (request) => ({
  id: request.id,
  generation: request.generation,
  stagePath: request.stagePath,
}));

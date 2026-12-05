import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

export const gzipAsync = promisify(gzip);
export const gunzipAsync = promisify(gunzip);

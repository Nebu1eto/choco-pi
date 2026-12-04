import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { isJsonObject, isString, type JsonObject, type JsonValue } from "../src/json.ts";

const fullReplies = new Set(["act", "actBatch", "cancel", "claim", "release"]);

interface Options {
  listen: string;
  upstream: string;
  log: string;
  cancelAfterMs?: number;
}

function parse(argv: string[]): Options {
  const value = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const listen = value("--listen");
  const upstream = value("--upstream");
  const log = value("--log");
  const cancel = value("--cancel-typetext-after-ms");
  if (!listen || !upstream || !log) throw new Error("usage: --listen --upstream --log required");
  const cancelAfterMs = cancel === undefined ? undefined : Number(cancel);
  if (cancelAfterMs !== undefined && !(Number.isSafeInteger(cancelAfterMs) && cancelAfterMs > 0))
    throw new Error("--cancel-typetext-after-ms must be a positive integer");
  return { listen, upstream, log, cancelAfterMs };
}

function recorded(cmd: string, reply: JsonObject): JsonObject {
  const { id: _id, ...rest } = reply;
  if (fullReplies.has(cmd)) return rest;
  const summary: JsonObject = { ok: rest.ok ?? null };
  if (rest.error !== undefined) summary.error = rest.error;
  const result = rest.result;
  if (isJsonObject(result) && isString(result.lookId)) summary.result = { lookId: result.lookId };
  return summary;
}

function lineOf(buffer: string): { line: string; rest: string } | undefined {
  const end = buffer.indexOf("\n");
  return end < 0 ? undefined : { line: buffer.slice(0, end), rest: buffer.slice(end + 1) };
}

function objectOf(line: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isJsonObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

class ProxyLog {
  readonly rows: JsonObject[] = [];
  readonly pending = new Map<string, JsonObject>();
  readonly #path: string;
  #seq = 0;
  #writing: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.#path = path;
  }

  nextSeq(): number {
    this.#seq += 1;
    return this.#seq;
  }

  flush(): Promise<void> {
    const snapshot = this.rows.map((row) => JSON.stringify(row)).join("\n");
    this.#writing = this.#writing
      .then(() => writeFile(this.#path, snapshot ? `${snapshot}\n` : ""))
      .catch((cause: unknown) => {
        console.error(
          `proxy log write failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      });
    return this.#writing;
  }
}

interface ProxyContext {
  options: Options;
  log: ProxyLog;
}

interface ProxiedClient {
  context: ProxyContext;
  client: Socket;
  upstream: Socket;
  open: JsonObject[];
  fromClient: string;
  fromUpstream: string;
}

function harnessCancel(
  context: ProxyContext,
  requestId: string,
  session: JsonValue | undefined,
): void {
  const { log, options } = context;
  const row: JsonObject = {
    id: `harness_cancel_${randomUUID()}`,
    cmd: "cancel",
    target: requestId,
    origin: "harness",
    seq: log.nextSeq(),
    at: Date.now(),
  };
  if (isJsonObject(session)) row.session = session;
  log.rows.push(row);
  void log.flush();
  const upstream = connect(options.upstream);
  let buffer = "";
  upstream.setEncoding("utf8");
  upstream.on("connect", () => {
    const { origin: _o, seq: _s, at: _a, ...wire } = row;
    upstream.write(`${JSON.stringify(wire)}\n`);
  });
  upstream.on("data", (chunk: string) => {
    buffer += chunk;
    const next = lineOf(buffer);
    if (!next) return;
    const reply = objectOf(next.line);
    row.respondedAt = Date.now();
    if (reply) {
      row.response = recorded("cancel", reply);
      if (reply.ok === true && reply.result !== undefined) row.ack = reply.result;
    }
    upstream.end();
    void log.flush();
  });
  upstream.on("error", (error) => {
    row.error = error.message;
    void log.flush();
  });
}

function scheduleTypeTextCancel(context: ProxyContext, request: JsonObject, row: JsonObject): void {
  const { cancelAfterMs } = context.options;
  const requestId = request.requestId;
  if (
    cancelAfterMs === undefined ||
    request.cmd !== "act" ||
    request.action !== "typeText" ||
    !isString(requestId)
  )
    return;
  const { pending } = context.log;
  pending.set(requestId, row);
  setTimeout(() => {
    if (pending.get(requestId) === row && row.response === undefined)
      harnessCancel(context, requestId, request.session);
  }, cancelAfterMs);
}

function recordClientRequests(proxied: ProxiedClient, chunk: Buffer): void {
  const { context, open } = proxied;
  const { log } = context;
  proxied.fromClient += chunk.toString("utf8");
  for (let next = lineOf(proxied.fromClient); next; next = lineOf(proxied.fromClient)) {
    proxied.fromClient = next.rest;
    const request = objectOf(next.line);
    if (!request) continue;
    const row: JsonObject = { ...request, origin: "pi", seq: log.nextSeq(), at: Date.now() };
    log.rows.push(row);
    open.push(row);
    scheduleTypeTextCancel(context, request, row);
  }
  void log.flush();
}

function recordUpstreamReply(proxied: ProxiedClient, line: string): void {
  const { open } = proxied;
  const reply = objectOf(line);
  const row = open.find((candidate) => candidate.id === reply?.id) ?? open[0];
  if (!row || !reply) return;
  open.splice(open.indexOf(row), 1);
  row.respondedAt = Date.now();
  row.response = recorded(isString(row.cmd) ? row.cmd : "", reply);
  if (row.cmd === "cancel" && reply.ok === true && reply.result !== undefined)
    row.ack = reply.result;
  if (isString(row.requestId)) proxied.context.log.pending.delete(row.requestId);
}

function recordUpstreamReplies(proxied: ProxiedClient, chunk: Buffer): void {
  proxied.fromUpstream += chunk.toString("utf8");
  for (let next = lineOf(proxied.fromUpstream); next; next = lineOf(proxied.fromUpstream)) {
    proxied.fromUpstream = next.rest;
    recordUpstreamReply(proxied, next.line);
  }
  void proxied.context.log.flush();
}

function proxyClient(context: ProxyContext, client: Socket): void {
  const upstream = connect(context.options.upstream);
  const proxied: ProxiedClient = {
    context,
    client,
    upstream,
    open: [],
    fromClient: "",
    fromUpstream: "",
  };
  client.on("data", (chunk: Buffer) => {
    upstream.write(chunk);
    recordClientRequests(proxied, chunk);
  });
  upstream.on("data", (chunk: Buffer) => {
    if (!client.destroyed) client.write(chunk);
    recordUpstreamReplies(proxied, chunk);
  });
  client.on("end", () => upstream.end());
  client.on("close", () => {
    const timer = setTimeout(() => upstream.destroy(), 120_000);
    upstream.once("close", () => {
      clearTimeout(timer);
    });
  });
  client.on("error", () => undefined);
  upstream.on("end", () => client.end());
  upstream.on("error", (error) => {
    for (const row of proxied.open) row.proxyError = error.message;
    client.destroy();
    void context.log.flush();
  });
}

async function main(): Promise<void> {
  const options = parse(process.argv.slice(2));
  const context: ProxyContext = { options, log: new ProxyLog(options.log) };
  const server = createServer((client: Socket) => {
    proxyClient(context, client);
  });

  await rm(options.listen, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.listen, () => {
      resolve();
    });
  });
  console.log(`proxy listening ${options.listen} -> ${options.upstream}`);
  const stop = (): void => {
    server.close();
    void context.log.flush().then(async () => {
      await rm(options.listen, { force: true });
      process.exit(0);
    });
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

await main();

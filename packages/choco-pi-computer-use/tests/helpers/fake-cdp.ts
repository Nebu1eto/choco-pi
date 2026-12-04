import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { replaceCdpTransportForTest, type CdpTransport } from "../../src/cdp.ts";
import { isJsonObject, isNumber, isString, type JsonObject } from "../../src/json.ts";
import { replacePlatformBackendForTest } from "../../src/platform/index.ts";

export interface FakeCdpCommand {
  id: number;
  method: string;
  params: JsonObject;
}

export type FakeCdpResponse = { result: JsonObject } | { error: string } | "close";

export interface FakeCdpPage {
  id: string;
  title: string;
  url: string;
}

export interface FakeCdpOptions {
  page?: FakeCdpPage;
  viewport?: [number, number];
  axNodes?: JsonObject[];
}

export interface FakeCdp {
  readonly port: number;
  readonly commands: FakeCdpCommand[];
  pages: FakeCdpPage[];
  listBroken: boolean;
  respond: ((command: FakeCdpCommand) => FakeCdpResponse | undefined) | undefined;
  hold: ((command: FakeCdpCommand, reply: () => void) => boolean) | undefined;
  inputCommands(from?: number): FakeCdpCommand[];
  close(): Promise<void>;
}

const INPUT_METHODS = new Set([
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Input.insertText",
  "Runtime.callFunctionOn",
]);

export function isConnectedProbe(command: FakeCdpCommand): boolean {
  return (
    command.method === "Runtime.callFunctionOn" &&
    command.params.returnByValue === true &&
    isString(command.params.functionDeclaration) &&
    command.params.functionDeclaration.includes("isConnected")
  );
}

export function nodeObjectId(backendNodeId: number): string {
  return `node-${backendNodeId}`;
}

function commandFrom(raw: string): FakeCdpCommand {
  const value: unknown = JSON.parse(raw);
  if (
    !isJsonObject(value) ||
    !isNumber(value.id) ||
    !isString(value.method) ||
    !isJsonObject(value.params)
  )
    throw new Error("Invalid CDP command");
  return { id: value.id, method: value.method, params: value.params };
}

function isTcpAddress(value: AddressInfo | string | null): value is AddressInfo {
  if (value === null || isString(value)) return false;
  return (
    Object.hasOwn(value, "port") &&
    Object.hasOwn(value, "address") &&
    Object.hasOwn(value, "family")
  );
}

function forbidden(): Promise<never> {
  return Promise.reject(new Error("Native backend must not be invoked"));
}

export function replaceWithForbiddenBackend(): () => void {
  return replacePlatformBackendForTest({
    name: "macos",
    ensureReady(_ctx, state) {
      return Promise.resolve(state);
    },
    listApps() {
      return Promise.resolve([]);
    },
    listRoots() {
      return Promise.resolve([]);
    },
    getFrontmost() {
      return forbidden();
    },
    focusWindow() {
      return forbidden();
    },
    restoreUserFocus() {
      return forbidden();
    },
    observe() {
      return forbidden();
    },
    act() {
      return forbidden();
    },
    readText() {
      return forbidden();
    },
    waitFor() {
      return forbidden();
    },
    isBrowserApp() {
      return false;
    },
    isChromeFamilyApp() {
      return false;
    },
    openBrowserLocation() {
      return forbidden();
    },
  });
}

function writePageList(res: ServerResponse, fake: FakeCdp, port: number): void {
  res.setHeader("Content-Type", "application/json");
  if (fake.listBroken) {
    res.end("not json");
    return;
  }
  res.end(
    JSON.stringify(
      fake.pages.map((entry) => ({
        ...entry,
        type: "page",
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${entry.id}`,
      })),
    ),
  );
}

async function listenOnLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!isTcpAddress(address)) throw new Error("Missing TCP address");
  return address.port;
}

function defaultCdpResult(command: FakeCdpCommand, options: FakeCdpOptions): JsonObject {
  if (command.method === "Runtime.evaluate") {
    const expression = isString(command.params.expression) ? command.params.expression : "";
    if (options.viewport && expression.includes("innerWidth"))
      return { result: { value: options.viewport } };
    return { result: { value: "Fixture page" } };
  }
  if (command.method === "Accessibility.getFullAXTree") return { nodes: options.axNodes ?? [] };
  if (command.method === "DOM.resolveNode")
    return {
      object: {
        objectId: nodeObjectId(
          isNumber(command.params.backendNodeId) ? command.params.backendNodeId : 0,
        ),
      },
    };
  if (isConnectedProbe(command)) return { result: { type: "boolean", value: true } };
  return {};
}

function cdpReplyPayload(
  command: FakeCdpCommand,
  response: Exclude<FakeCdpResponse, "close">,
): JsonObject {
  return "error" in response
    ? { id: command.id, error: { message: response.error } }
    : { id: command.id, result: response.result };
}

function createFakeTransport(fake: FakeCdp, options: FakeCdpOptions): CdpTransport {
  let readyState: number = WebSocket.OPEN;
  const transport: CdpTransport = {
    get readyState() {
      return readyState;
    },
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    close() {
      readyState = WebSocket.CLOSED;
    },
    send(data) {
      const command = commandFrom(data);
      fake.commands.push(command);
      const response = fake.respond?.(command) ?? { result: defaultCdpResult(command, options) };
      if (response === "close") {
        readyState = WebSocket.CLOSED;
        queueMicrotask(() => transport.onclose?.(new CloseEvent("close")));
        return;
      }
      const payload = cdpReplyPayload(command, response);
      const reply = () =>
        transport.onmessage?.(new MessageEvent("message", { data: JSON.stringify(payload) }));
      if (!fake.hold?.(command, reply)) queueMicrotask(reply);
    },
  };
  queueMicrotask(() => transport.onopen?.(new Event("open")));
  return transport;
}

async function closeFakeCdp(
  server: Server,
  restoreTransport: () => void,
  previousPort: string | undefined,
): Promise<void> {
  restoreTransport();
  if (previousPort === undefined) delete process.env.PI_COMPUTER_USE_CDP_PORT;
  else process.env.PI_COMPUTER_USE_CDP_PORT = previousPort;
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    }),
  );
}

export async function startFakeCdp(options: FakeCdpOptions = {}): Promise<FakeCdp> {
  const page = options.page ?? { id: "fixture", title: "Fixture", url: "about:blank" };
  let port = 0;
  const server: Server = createServer((_req, res) => {
    writePageList(res, fake, port);
  });
  port = await listenOnLoopback(server);
  const previousPort = process.env.PI_COMPUTER_USE_CDP_PORT;
  process.env.PI_COMPUTER_USE_CDP_PORT = String(port);
  const restoreTransport = replaceCdpTransportForTest(() => createFakeTransport(fake, options));
  const fake: FakeCdp = {
    port,
    commands: [],
    pages: [page],
    listBroken: false,
    respond: undefined,
    hold: undefined,
    inputCommands(from = 0) {
      return fake.commands
        .slice(from)
        .filter((command) => INPUT_METHODS.has(command.method) && !isConnectedProbe(command));
    },
    close: () => closeFakeCdp(server, restoreTransport, previousPort),
  };
  return fake;
}

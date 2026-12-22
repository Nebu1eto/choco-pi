import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  bool,
  compile,
  lit,
  nullable,
  obj,
  opt,
  str,
  union,
  type Static,
  type Validator,
} from "@earendil-works/pi-schema";
import { errorMessage } from "@choco-pi/shared/value-guards";
import { validateSpawnCwd } from "./agent-manager.ts";
import type { SpawnOptions } from "./manager/contracts.ts";
import { resolveModel } from "./model-resolver.ts";
import { isWithinModelScope } from "./model-scope.ts";
import { chooseVariant, loadPreferredVariants } from "./model-tiers.ts";
import { IsolationModeSchema, ThinkingLevelSchema } from "./types.ts";
import { finiteNum, isString } from "./value-guards.ts";

type RpcEventPayload = Parameters<Parameters<ExtensionAPI["events"]["on"]>[1]>[0];

export interface EventBus {
  on: ExtensionAPI["events"]["on"];
  emit: ExtensionAPI["events"]["emit"];
}

export type RpcReply<T = void> = { success: true; data?: T } | { success: false; error: string };

export const PROTOCOL_VERSION = 2;

export interface SpawnCapable {
  spawn(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: string,
    prompt: string,
    options: SpawnOptions,
  ): string;
  abort(id: string): boolean;
}

export interface RpcDeps {
  events: EventBus;
  pi: ExtensionAPI;
  getCtx: () => ExtensionContext | undefined;
  manager: SpawnCapable;
  refreshAgents?: () => Promise<void>;
}

export interface RpcHandle {
  unsubPing: () => void;
  unsubSpawn: () => void;
  unsubStop: () => void;
}

const RpcRequestSchema = obj({ requestId: str({ minLength: 1 }) }, { open: true });

const RpcModelSchema = union([str(), obj({ provider: str(), id: str() }, { open: true })]);

const RpcBudgetsSchema = obj(
  {
    timeoutMs: opt(finiteNum()),
    maxToolCalls: opt(finiteNum()),
    maxTokens: opt(finiteNum()),
    idleTimeoutMs: opt(finiteNum()),
  },
  { open: true },
);

const RpcSpawnOptionsSchema = obj(
  {
    description: opt(str()),
    name: opt(str()),
    model: opt(RpcModelSchema),
    maxTurns: opt(finiteNum()),
    budgets: opt(RpcBudgetsSchema),
    isolated: opt(bool()),
    inheritContext: opt(bool()),
    thinkingLevel: opt(ThinkingLevelSchema),
    isBackground: opt(bool()),
    bypassQueue: opt(bool()),
    isolation: opt(IsolationModeSchema),
    cwd: opt(nullable(str())),
    fast_mode: opt(bool()),
    daybreak: opt(bool()),
    fastModeRequested: opt(bool()),
    daybreakRequested: opt(union([bool(), lit("auto")])),
  },
  { open: true },
);

type RpcRequestEnvelope = Static<typeof RpcRequestSchema>;
type RpcSpawnOptions = Static<typeof RpcSpawnOptionsSchema>;
type RpcModel = Static<typeof RpcModelSchema>;

const isRpcRequest = compile(RpcRequestSchema).check;
const isReplyAddress = compile(obj({ requestId: str() }, { open: true })).check;
const isSpawnTarget = compile(
  obj({ type: str({ minLength: 1 }), prompt: str() }, { open: true }),
).check;
const spawnRequestValidator = compile(
  obj(
    {
      requestId: str({ minLength: 1 }),
      type: str({ minLength: 1 }),
      prompt: str(),
      options: opt(RpcSpawnOptionsSchema),
    },
    { open: true },
  ),
);
const isStopRequest = compile(
  obj({ requestId: str({ minLength: 1 }), agentId: str({ minLength: 1 }) }, { open: true }),
).check;

interface RpcRequest {
  requestId: string;
}

interface SpawnRpcRequest extends RpcRequest {
  type: string;
  prompt: string;
  options: RpcSpawnOptions;
}

interface StopRpcRequest extends RpcRequest {
  agentId: string;
}

function requireRequestId(raw: RpcEventPayload): asserts raw is RpcRequestEnvelope {
  if (!isRpcRequest(raw)) throw new Error("RPC requestId must be a non-empty string");
}

function firstViolation<T>(validator: Validator<T>, raw: RpcEventPayload): string {
  const [first] = validator.errors(raw);
  return first === undefined ? "schema mismatch" : `${first.path || "/"} ${first.message}`;
}

function parsePingRequest(raw: RpcEventPayload): RpcRequest {
  requireRequestId(raw);
  return { requestId: raw.requestId };
}

function parseSpawnRequest(raw: RpcEventPayload): SpawnRpcRequest {
  requireRequestId(raw);
  if (!isSpawnTarget(raw)) throw new Error("Spawn RPC requires string type and prompt");
  if (!spawnRequestValidator.check(raw)) {
    throw new Error(`Spawn RPC options are invalid: ${firstViolation(spawnRequestValidator, raw)}`);
  }
  const { requestId, type, prompt, options } = raw;
  return { requestId, type, prompt, options: options ?? {} };
}

function parseStopRequest(raw: RpcEventPayload): StopRpcRequest {
  requireRequestId(raw);
  if (!isStopRequest(raw)) throw new Error("Stop RPC requires a non-empty string agentId");
  return { requestId: raw.requestId, agentId: raw.agentId };
}

function replyAddressOf(raw: RpcEventPayload): string {
  return isReplyAddress(raw) ? raw.requestId : "invalid";
}

async function resolveRpcModelName(modelName: string, ctx: ExtensionContext): Promise<Model<Api>> {
  const resolution = resolveModel(modelName, ctx.modelRegistry);
  if (resolution.tag === "error") throw new Error(resolution.message);
  const choice = chooseVariant(
    resolution.model,
    await loadPreferredVariants(),
    ctx.modelRegistry,
    (candidate) => isWithinModelScope(candidate, ctx.cwd, ctx.modelRegistry),
  );
  return choice.model;
}

function registeredRpcModel(model: { provider: string; id: string }, ctx: ExtensionContext) {
  const found = ctx.modelRegistry.find(model.provider, model.id);
  if (found === undefined) throw new Error(`Model not found: "${model.provider}/${model.id}".`);
  return found;
}

async function resolveRpcModel(model: RpcModel, ctx: ExtensionContext): Promise<Model<Api>> {
  if (isString(model)) return resolveRpcModelName(model, ctx);
  return registeredRpcModel(model, ctx);
}

function rpcSpawnOptions(
  type: string,
  options: RpcSpawnOptions,
  model: Model<Api> | undefined,
): SpawnOptions {
  const { budgets } = options;
  return {
    description: options.description ?? type,
    name: options.name,
    model,
    maxTurns: options.maxTurns,
    budgets: budgets && {
      timeoutMs: budgets.timeoutMs,
      maxToolCalls: budgets.maxToolCalls,
      maxTokens: budgets.maxTokens,
      idleTimeoutMs: budgets.idleTimeoutMs,
    },
    isolated: options.isolated,
    inheritContext: options.inheritContext,
    thinkingLevel: options.thinkingLevel,
    isBackground: options.isBackground,
    bypassQueue: options.bypassQueue,
    isolation: options.isolation,
    cwd: options.cwd ?? undefined,
    fastModeRequested: options.fast_mode ?? options.fastModeRequested,
    daybreakRequested: options.daybreak ?? options.daybreakRequested,
  };
}

function handleRpc<P extends RpcRequest, R>(
  events: EventBus,
  channel: string,
  parse: (raw: RpcEventPayload) => P,
  fn: (params: P) => R | Promise<R>,
): () => void {
  const handle = async (raw: RpcEventPayload): Promise<void> => {
    try {
      const params = parse(raw);
      const data = await fn(params);
      const reply: RpcReply<R> = { success: true };
      if (data !== undefined) reply.data = data;
      events.emit(`${channel}:reply:${params.requestId}`, reply);
    } catch (err) {
      events.emit(`${channel}:reply:${replyAddressOf(raw)}`, {
        success: false,
        error: errorMessage(err),
      });
    }
  };
  return events.on(channel, (raw) => {
    void handle(raw);
  });
}

export function registerRpcHandlers(deps: RpcDeps): RpcHandle {
  const { events, pi, getCtx, manager, refreshAgents } = deps;
  let spawnSubscribed = true;

  const liveCtx = (): ExtensionContext => {
    if (!spawnSubscribed) throw new Error("Subagent RPC handler was disposed");
    const ctx = getCtx();
    if (!ctx) throw new Error("No active session");
    return ctx;
  };

  const unsubPing = handleRpc(events, "subagents:rpc:ping", parsePingRequest, () => {
    return { version: PROTOCOL_VERSION };
  });

  const unsubSpawn = handleRpc(
    events,
    "subagents:rpc:spawn",
    parseSpawnRequest,
    async ({ type, prompt, options }) => {
      await Promise.all([refreshAgents?.(), validateSpawnCwd(options.cwd)]);
      const ctx = liveCtx();
      const spawnWith = (model: Model<Api> | undefined) => ({
        id: manager.spawn(pi, ctx, type, prompt, rpcSpawnOptions(type, options, model)),
      });
      if (options.model === undefined) return spawnWith(undefined);
      const model = await resolveRpcModel(options.model, ctx);
      if (liveCtx() !== ctx) {
        throw new Error(
          "Session changed while the spawn request was prepared; nothing was started.",
        );
      }
      return spawnWith(model);
    },
  );

  const unsubStop = handleRpc(events, "subagents:rpc:stop", parseStopRequest, ({ agentId }) => {
    if (!manager.abort(agentId)) throw new Error("Agent not found");
  });

  return {
    unsubPing,
    unsubSpawn: () => {
      spawnSubscribed = false;
      unsubSpawn();
    },
    unsubStop,
  };
}

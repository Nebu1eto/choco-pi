import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { compile, lit, obj, str } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import type { RecordValue } from "./assertions.ts";
import { isJsonObject } from "../src/json.ts";
import type { Plan } from "./isolation.ts";
import type { ScenarioId } from "./scenarios/index.ts";
import {
  KILL_GRACE_MS,
  WAIT_BOUND_MS,
  closeSink,
  drainOutput,
  escalate,
  exitOf,
  sink,
  stopProcess,
  within,
  type Bounded,
  type Exit,
} from "./process.ts";
interface InterventionRequest {
  id: string;
  cmd: "look" | "act";
  session: { id: string; generation: number };
  budgetMs: number;
  fixtureMutation?: string;
  policy?: string;
  action?: string;
  x?: number;
  y?: number;
}
type WireRequest =
  | InterventionRequest
  | { id: string; cmd: "diagnostics" | "checkPermissions" }
  | { id: string; cmd: "claim" | "release"; session: { id: string; generation: number } };
export async function wire(socket: string, request: WireRequest): Promise<RecordValue> {
  return new Promise((resolve, reject) => {
    const client = connect(socket);
    let buffer = "";
    const timer = setTimeout(() => {
      client.destroy();
      reject(new Error("WIRE_TIMEOUT"));
    }, 2000);
    client.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    client.once("connect", () => client.write(`${JSON.stringify(request)}\n`));
    client.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      clearTimeout(timer);
      client.end();
      try {
        const response: unknown = JSON.parse(buffer.slice(0, end));
        if (!isJsonObject(response)) throw new Error("INVALID_WIRE_RESPONSE");
        resolve(response);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}
export interface LaunchResult {
  code: number;
  timedOut: boolean;
  intervention?: RecordValue;
  defects: string[];
}
const isToolExecutionEnd = compile(
  obj({ type: lit("tool_execution_end"), toolName: str() }, { open: true }),
).check;

function parseEventLine(line: string): RuntimeValue {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function finishedToolName(line: string): string | undefined {
  const event = parseEventLine(line);
  return isToolExecutionEnd(event) ? event.toolName : undefined;
}

interface EventScan {
  p: Plan;
  mutate?: () => Promise<RecordValue>;
  buffer: string;
  pending?: InterventionTrigger;
  intervention?: Promise<Bounded<RecordValue>>;
}

interface InterventionTrigger {
  toolName: string;
  start: (scan: EventScan) => Promise<RecordValue>;
}

function staleObservation(scan: EventScan): Promise<RecordValue> {
  const { p, mutate } = scan;
  if (mutate) return mutate();
  return wire(p.socket, {
    id: randomUUID(),
    cmd: "look",
    session: { id: p.sessionId, generation: 0 },
    budgetMs: 2000,
    fixtureMutation: "bump_root_generation",
  });
}

function competingClientAct(scan: EventScan): Promise<RecordValue> {
  return wire(scan.p.socket, {
    id: randomUUID(),
    cmd: "act",
    session: { id: randomUUID(), generation: 0 },
    budgetMs: 2000,
    policy: "background",
    action: "click",
    x: 1,
    y: 1,
  });
}

const INTERVENTION_TRIGGERS = new Map<ScenarioId, InterventionTrigger>([
  ["S5", { toolName: "observe_ui", start: staleObservation }],
  ["S7", { toolName: "act_ui", start: competingClientAct }],
]);

function scanEventChunk(scan: EventScan, chunk: Buffer): void {
  const trigger = scan.pending;
  if (!trigger) return;
  scan.buffer += chunk.toString("utf8");
  let newline = scan.buffer.indexOf("\n");
  while (newline >= 0) {
    const line = scan.buffer.slice(0, newline);
    scan.buffer = scan.buffer.slice(newline + 1);
    if (finishedToolName(line) === trigger.toolName) {
      scan.pending = undefined;
      scan.intervention = within(trigger.start(scan), WAIT_BOUND_MS);
      return;
    }
    newline = scan.buffer.indexOf("\n");
  }
}

function exitCode(ended: Bounded<Exit>, defects: string[]): number {
  if (!ended.ok) defects.push(`pi did not exit (${ended.error})`);
  else if (ended.value.error) defects.push(`pi spawn error (${ended.value.error})`);
  else if (Number.isInteger(ended.value.code)) return Number(ended.value.code);
  return 1;
}

async function settledIntervention(
  intervention: Promise<Bounded<RecordValue>> | undefined,
  defects: string[],
): Promise<RecordValue | undefined> {
  if (!intervention) return undefined;
  const answer = await intervention;
  if (answer.ok) return answer.value;
  defects.push(`intervention (${answer.error})`);
  return undefined;
}

export async function launch(
  p: Plan,
  deadline: AbortSignal,
  scenario: ScenarioId,
  mutate?: () => Promise<RecordValue>,
): Promise<LaunchResult> {
  if (deadline.aborted) return { code: 1, timedOut: true, defects: [] };
  await mkdir(join(p.events, ".."), { recursive: true });
  if (deadline.aborted) return { code: 1, timedOut: true, defects: [] };
  const out = sink(p.events);
  const err = sink(p.stderr);
  const child = spawn(p.executable, p.args, {
    cwd: p.cwd,
    env: p.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exit = exitOf(child);
  child.stderr.on("data", (chunk: Buffer) => err.stream.write(chunk));
  const scan: EventScan = { p, mutate, buffer: "", pending: INTERVENTION_TRIGGERS.get(scenario) };
  child.stdout.on("data", (chunk: Buffer) => {
    out.stream.write(chunk);
    scanEventChunk(scan, chunk);
  });
  let timedOut = false;
  let cancelKill: (() => void) | undefined;
  const onDeadline = (): void => {
    timedOut = true;
    cancelKill = escalate(child);
  };
  deadline.addEventListener("abort", onDeadline, { once: true });
  const defects: string[] = [];
  try {
    const code = exitCode(await exitOrDeadline(exit, deadline), defects);
    const settled = await settledIntervention(scan.intervention, defects);
    return { code, timedOut, intervention: settled, defects };
  } finally {
    deadline.removeEventListener("abort", onDeadline);
    cancelKill?.();
    const stop = await stopProcess(child, "pi");
    if (stop) defects.push(stop);
    const drain = await drainOutput(child, "pi");
    if (drain) defects.push(drain);
    defects.push(...(await closeSink(out, "events")), ...(await closeSink(err, "stderr")));
  }
}
async function exitOrDeadline(exit: Promise<Exit>, deadline: AbortSignal): Promise<Bounded<Exit>> {
  if (!deadline.aborted) {
    const aborted = new Promise<void>((resolve) => {
      deadline.addEventListener(
        "abort",
        () => {
          resolve();
        },
        { once: true },
      );
    });
    const first = await Promise.race([exit.then(() => true), aborted.then(() => false)]);
    if (first) return { ok: true, value: await exit };
  }
  return within(exit, KILL_GRACE_MS + WAIT_BOUND_MS);
}

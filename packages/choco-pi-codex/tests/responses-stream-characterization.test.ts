import assert from "node:assert/strict";
import test from "node:test";
import { parseJsonValue } from "@choco-pi/shared/json";
import {
  arr,
  compile,
  map,
  num,
  obj,
  opt,
  str,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";
import { readGolden } from "../../../tests/helpers/golden.ts";
import { runProxyScenario } from "./responses-proxy-scenario.ts";
import { runStreamScenario, streamScenarios } from "./responses-stream-scenarios.ts";

const OPEN = { open: true } as const;
const finalMessageSchema = obj(
  {
    content: arr(unknown()),
    stopReason: str(),
    usage: unknown(),
    errorMessage: opt(str()),
    responseId: opt(str()),
  },
  OPEN,
);
const streamRunSchema = obj(
  {
    pushed: arr(str()),
    items: arr(str()),
    output: finalMessageSchema,
    error: opt(obj({ name: str(), message: str() }, OPEN)),
  },
  OPEN,
);
const proxyRunSchema = obj(
  { requests: arr(unknown()), eventTypes: arr(str()), message: finalMessageSchema },
  OPEN,
);
const pushedEventSchema = obj(
  { type: str(), contentIndex: opt(num()), delta: opt(str()), reason: opt(str()) },
  OPEN,
);

const StreamRun = compile(streamRunSchema);
const ProxyRun = compile(proxyRunSchema);
const PushedEvent = compile(pushedEventSchema);
const RecordedRuns = compile(map(unknown()));

type FinalMessage = Static<typeof finalMessageSchema>;

function finalMessage(message: FinalMessage) {
  const { content, stopReason, usage, errorMessage, responseId } = message;
  return { content, stopReason, usage, errorMessage, responseId };
}

function pushedEvent(text: string) {
  const event = parseJsonValue(text);
  assert.ok(PushedEvent.check(event), "every pushed event has a type");
  const { type, contentIndex, delta, reason } = event;
  return { type, contentIndex, delta, reason };
}

function streamObservables(recorded: Static<typeof streamRunSchema>) {
  return {
    events: recorded.pushed.map(pushedEvent),
    items: recorded.items.map((item) => parseJsonValue(item)),
    final: finalMessage(recorded.output),
    error: recorded.error,
  };
}

function proxyObservables(recorded: Static<typeof proxyRunSchema>) {
  return {
    requests: recorded.requests,
    eventTypes: recorded.eventTypes,
    final: finalMessage(recorded.message),
  };
}

function streamRun(value: string | undefined) {
  const recorded = value === undefined ? undefined : parseJsonValue(value);
  assert.ok(StreamRun.check(recorded), "the stream run has the recorded shape");
  return streamObservables(recorded);
}

function proxyRun(value: string | undefined) {
  const recorded = value === undefined ? undefined : parseJsonValue(value);
  assert.ok(ProxyRun.check(recorded), "the proxy run has the recorded shape");
  return proxyObservables(recorded);
}

const goldens = new Map(
  Object.entries(
    await readGolden(
      new URL("./responses-stream-characterization.golden.json", import.meta.url),
      RecordedRuns,
    ),
  ).map(([name, value]) => [name, JSON.stringify(value)]),
);

for (const [name, scenario] of Object.entries(streamScenarios)) {
  test(`stream characterization: ${name}`, async () => {
    assert.deepEqual(streamRun(await runStreamScenario(scenario)), streamRun(goldens.get(name)));
  });
}

for (const modelId of ["gpt-5.4", "gpt-5.6-sol"]) {
  test(`proxy characterization: ${modelId}`, async () => {
    assert.deepEqual(
      proxyRun(await runProxyScenario(modelId)),
      proxyRun(goldens.get(`proxy ${modelId}`)),
    );
  });
}

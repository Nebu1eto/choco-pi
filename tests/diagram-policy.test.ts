import assert from "node:assert/strict";
import test from "node:test";
import { arr, compile, obj, str, unknown } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import { defaultExtensionContext, loadFixtureExtension } from "./helpers/host-fixtures.ts";
import { assertValid } from "./helpers/schema-assert.ts";
import diagramPolicy, {
  containsDrawnDiagram,
  DIAGRAM_REMINDER,
} from "../profile/extensions/diagram-policy.ts";

const patchedMessagesValidator = compile(
  obj({ messages: arr(obj({ role: str(), content: unknown() }, { open: true })) }, { open: true }),
);

async function loadPolicy() {
  const fixture = await loadFixtureExtension(diagramPolicy);
  const ctx = defaultExtensionContext();
  const send = async (event: string, payload: RuntimeValue): Promise<RuntimeValue> => {
    const [result] = await fixture.emit(event, payload, ctx);
    return result;
  };
  return {
    messageEnd: (payload: RuntimeValue) => send("message_end", payload),
    context: (payload: RuntimeValue) => send("context", payload),
  };
}

const REAL_VIOLATION = [
  "Topology:",
  "",
  "```",
  "browser :5173  \u2500\u2500/api proxy\u2500\u2500\u25ba  validation-api :22200 \u2500\u2500HTTP\u2500\u2500\u25ba  NovaID :22000",
  "                                    \u2514\u2500\u2500\u2500\u2500\u2500\u2500 same PostgreSQL \u2500\u2500\u2500\u2500\u2500\u2518",
  "```",
].join("\n");

test("the real ASCII sketch from the reported session is caught", () => {
  assert.equal(containsDrawnDiagram(REAL_VIOLATION), true);
});

test("plain ASCII box and arrow art is caught", () => {
  const art = [
    "```",
    "+-----+     +-----+",
    "|  a  | --> |  b  |",
    "+-----+     +-----+",
    "```",
  ].join("\n");
  assert.equal(containsDrawnDiagram(art), true);
});

test("mermaid blocks are the compliant form and never flagged", () => {
  const mermaid = ["```mermaid", "flowchart TD", "  browser --> api", "  api --> db", "```"].join(
    "\n",
  );
  assert.equal(containsDrawnDiagram(mermaid), false);
});

test("prose, tables, and pasted output are not diagrams", () => {
  assert.equal(containsDrawnDiagram("The request goes browser \u2192 api \u2192 db."), false);
  const table = ["| step | port |", "| ---- | ---- |", "| api  | 2200 |"].join("\n");
  assert.equal(containsDrawnDiagram(table), false);
  const tree = [
    "```sh",
    "node_modules",
    "\u251c\u2500\u2500 pi-tui",
    "\u2514\u2500\u2500 typebox",
    "```",
  ].join("\n");
  assert.equal(containsDrawnDiagram(tree), false, "pasted command output stays exempt");
  const diff = ["```diff", "-  old --> path", "+  new --> path", "```"].join("\n");
  assert.equal(containsDrawnDiagram(diff), false);
});

test("a violation arms exactly one reminder on the next request context", async () => {
  const { messageEnd, context } = await loadPolicy();

  const baseline = await context({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(baseline, undefined, "no reminder without a violation");

  await messageEnd({
    message: { role: "assistant", content: [{ type: "text", text: REAL_VIOLATION }] },
  });
  const patched = assertValid(
    patchedMessagesValidator,
    await context({ messages: [{ role: "user", content: "hi" }] }),
    "context patch",
  );
  assert.equal(patched.messages.length, 2);
  assert.equal(patched.messages[1]?.content, DIAGRAM_REMINDER);

  assert.equal(
    await context({ messages: [{ role: "user", content: "hi" }] }),
    undefined,
    "the reminder fires once, not on every later request",
  );
});

test("a compliant answer never arms the reminder", async () => {
  const { messageEnd, context } = await loadPolicy();
  await messageEnd({
    message: { role: "assistant", content: [{ type: "text", text: "browser \u2192 api. Done." }] },
  });
  assert.equal(await context({ messages: [] }), undefined);
});

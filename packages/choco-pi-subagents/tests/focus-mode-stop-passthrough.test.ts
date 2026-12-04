import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Container } from "@earendil-works/pi-tui";
import { FocusedAgentController } from "../src/ui/focus-mode.ts";
import { promiseFrom } from "../src/promise-from.ts";
import { makeAgentRecord } from "./fixtures/agents.ts";
import { ownMethod } from "./fixtures/own-method.ts";
import { hostTui } from "./fixtures/tui.ts";
import { modellessHost } from "./sdk-fixture.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

async function setup(t: TestContext) {
  const { session } = await modellessHost(t);
  session.subscribe = () => () => {};
  const record = makeAgentRecord({
    id: "agent-7",
    type: "implementer",
    handle: "implementer",
    description: "focused work",
    status: "running",
    toolUses: 0,
    startedAt: Date.now(),
    lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
    compactionCount: 0,
    session,
  });
  const hostSubmits: string[] = [];
  const steered: string[] = [];
  const aborted: string[] = [];
  const editor = {
    text: "",
    onSubmit(text: string) {
      hostSubmits.push(text);
    },
    getText() {
      return this.text;
    },
    setText(text: string) {
      this.text = text;
    },
    addToHistory(_text: string) {},
    render: (_width: number): string[] => [],
    invalidate() {},
    handleInput(data: string) {
      if (data === "\r") {
        const text = this.text;
        this.text = "";
        this.onSubmit(text);
      }
    },
  };
  const hostOnSubmit = ownMethod(editor, "onSubmit");
  const document = { render: (_width: number) => ["ORCHESTRATOR"], invalidate() {} };
  const editorContainer = new Container();
  editorContainer.addChild(editor);
  const tui = hostTui([document, editorContainer], editor);
  const controller = new FocusedAgentController(
    {
      steer(id, message) {
        steered.push(`${id}:${message}`);
        return true;
      },
      abort(id) {
        aborted.push(id);
        return true;
      },
      resume() {
        return promiseFrom(() => {
          return undefined;
        });
      },
      setFastMode: () => undefined,
    },
    { hasSwitcher: () => true },
  );
  controller.setUICtx({ setWidget() {}, notify() {} });
  assert.equal(controller.focus(record, tui, theme), true);
  return { controller, editor, hostOnSubmit, hostSubmits, steered, aborted };
}

for (const command of [
  "/stop",
  "/stop all",
  "/stop agent implementer",
  "/resume-work",
  "  /STOP  ",
]) {
  test(`focused prompt hands ${JSON.stringify(command)} to the host submit path, not the child`, async (t) => {
    const { controller, editor, hostOnSubmit, hostSubmits, steered, aborted } = await setup(t);
    editor.setText(command);
    editor.handleInput("\r");

    assert.deepEqual(hostSubmits, [command], "host's own onSubmit received the command");
    assert.deepEqual(steered, [], "child is not steered");
    assert.deepEqual(aborted, [], "child is not aborted");
    assert.ok(editor.onSubmit === hostOnSubmit, "host submit handler is left in place");
    assert.equal(controller.getState().kind, "agent", "focus is retained");
    controller.dispose();
  });
}

for (const text of ["please /stop that", "/stopper", "/resume-workers now", "hello"]) {
  test(`focused prompt still steers ${JSON.stringify(text)} to the child`, async (t) => {
    const { controller, editor, hostSubmits, steered } = await setup(t);
    editor.setText(text);
    editor.handleInput("\r");

    assert.deepEqual(steered, [`agent-7:${text}`]);
    assert.deepEqual(hostSubmits, [], "host submit path is not used");
    controller.dispose();
  });
}

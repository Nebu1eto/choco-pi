import assert from "node:assert/strict";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { modelPickerSubmenu } from "../extensions/zentui/model-picker.ts";
import { filterModelChoices, sortModelChoices } from "../extensions/zentui/model-search.ts";

initTheme("dark", false);

const choices = [
  { provider: "p", id: "gamma" },
  { provider: "p", id: "beta", rank: 2 },
  { provider: "p", id: "alpha", rank: 1, label: "Fast Draft" },
  { provider: "a", id: "zed" },
  { provider: "p", id: "delta" },
];

test("sorts by provider, then rank with unranked last, then id", () => {
  assert.deepEqual(
    sortModelChoices(choices).map(({ provider, id }) => `${provider}/${id}`),
    ["a/zed", "p/alpha", "p/beta", "p/delta", "p/gamma"],
  );
});

test("search matches the label and demotes higher ranks among similar matches", () => {
  const equal = [
    { provider: "p", id: "m-3b-one", rank: 3 },
    { provider: "p", id: "m-3b-two", rank: 1 },
    { provider: "p", id: "m-3b-three" },
  ];
  assert.deepEqual(
    filterModelChoices(equal, "3b").map((choice) => choice.id),
    ["m-3b-three", "m-3b-two", "m-3b-one"],
  );
  assert.deepEqual(
    filterModelChoices(choices, "draft").map((choice) => choice.id),
    ["alpha"],
  );
});

test("compact version queries rank the matching family ahead of sibling families", () => {
  const claude = [
    { provider: "anthropic", id: "claude-sonnet-5-5" },
    { provider: "anthropic", id: "claude-sonnet-5-6" },
    { provider: "anthropic", id: "claude-opus-5-5" },
    { provider: "anthropic", id: "claude-opus-5-6" },
  ];
  const ranked = (query: string) => filterModelChoices(claude, query).map((choice) => choice.id);
  assert.equal(ranked("opus56")[0], "claude-opus-5-6");
  assert.deepEqual(ranked("opus55"), [
    "claude-opus-5-5",
    "claude-opus-5-6",
    "claude-sonnet-5-5",
    "claude-sonnet-5-6",
  ]);
  assert.equal(ranked("sonnet55")[0], "claude-sonnet-5-5");
});

test("picker renders the label suffix, filters by label and selects the match", () => {
  const picked: string[] = [];
  const picker = modelPickerSubmenu({ choices, onPick: (value) => picked.push(value) })(
    "p/gamma",
    () => {},
  );
  const lines = picker.render(100).map(stripTerminalSequences);
  assert.match(lines.find((line) => line.includes("p/alpha")) ?? "", /p\/alpha\s+Fast Draft/);
  assert.match(lines.find((line) => line.startsWith("→")) ?? "", /p\/gamma/);
  picker.handleInput?.("draft");
  assert.equal(picker.render(100).map(stripTerminalSequences).slice(1).length, 1);
  picker.handleInput?.("\r");
  assert.deepEqual(picked, ["p/alpha"]);
});

import assert from "node:assert/strict";
import test from "node:test";
import { deleteGlobalSlot, writeGlobalSlot } from "@choco-pi/shared/symbols";
import type { PreferencesExtraSection } from "../profile/extensions/lib/agent-preferences.ts";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";
import {
  buildCodexPreferencesSections,
  CODEX_PREFERENCES_PROVIDER_SYMBOL,
  codexOutcomeRunner,
} from "../profile/extensions/lib/codex-preferences.ts";
import { buildPublishedPreferencesSections } from "../profile/extensions/lib/preference-providers.ts";
import { makeExtensionCommandContext } from "./helpers/host-fixtures.ts";

const PROVIDER = Symbol("test.preferences-provider");

const section: PreferencesExtraSection = {
  id: "valid",
  label: "Valid",
  buildItems: () => [],
  handleChange: () => ({ kind: "update" }),
};

function published(symbol: symbol, provider: RuntimeValue, run: () => Promise<void> | void) {
  return async () => {
    writeGlobalSlot(symbol, provider);
    try {
      await run();
    } finally {
      deleteGlobalSlot(symbol);
    }
  };
}

test(
  "a provider contributes only the sections the panel can lay out",
  published(
    PROVIDER,
    { buildSections: () => [section, { id: "no-label", buildItems: () => [] }, null] },
    () => {
      const sections = buildPublishedPreferencesSections(PROVIDER, makeExtensionCommandContext());
      assert.deepEqual(
        sections.map((entry) => entry.id),
        ["valid"],
      );
    },
  ),
);

test(
  "a provider that throws or returns no list contributes nothing",
  published(
    PROVIDER,
    {
      buildSections: () => {
        throw new Error("broken provider");
      },
    },
    () => {
      assert.deepEqual(
        buildPublishedPreferencesSections(PROVIDER, makeExtensionCommandContext()),
        [],
      );
    },
  ),
);

test(
  "Codex sections appear only while Codex also handles their outcomes",
  published(CODEX_PREFERENCES_PROVIDER_SYMBOL, { buildSections: () => [section] }, () => {
    assert.equal(codexOutcomeRunner(), undefined);
    assert.deepEqual(buildCodexPreferencesSections(makeExtensionCommandContext()), []);
  }),
);

test(
  "a Codex outcome reports the focus it returns and ignores anything else",
  published(
    CODEX_PREFERENCES_PROVIDER_SYMBOL,
    {
      buildSections: () => [section],
      runOutcome: (outcome: string) =>
        Promise.resolve(outcome === "codex:edit-config" ? { section: "codex" } : { section: 7 }),
    },
    async () => {
      const ctx = makeExtensionCommandContext();
      const run = codexOutcomeRunner();
      assert.ok(run);
      assert.equal(buildCodexPreferencesSections(ctx).length, 1);
      assert.deepEqual(await run("codex:edit-config", ctx), { section: "codex" });
      assert.equal(await run("codex:other", ctx), undefined);
    },
  ),
);

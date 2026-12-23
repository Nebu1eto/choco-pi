# Verification map

This guide is for people changing choco-pi itself. It answers one question: I changed X; what must I run before I trust it? The `verify` skill also reads this file as the repository's verification map when a `verifier` agent reproduces review claims here.

## Required gates

Every root code change runs all four gates before completion (`AGENTS.md`):

```sh
pnpm lint
pnpm fmt:check
pnpm typecheck
pnpm test
```

Run them with the toolchain that `mise.toml` pins, Node.js 26.15.1 and pnpm 12.30.1 ([Development environment](en/development.md#development-environment)).

`pnpm test` runs two groups one after the other and prints whether each passed; a failure in either fails the run:

- the `node:test` files in `tests/`, `packages/*/tests/`, and `packages/choco-pi-computer-use/e2e/` (these check the harness and need no desktop, browser, or permission);
- the Vitest files of `packages/choco-pi-provider-synthetic`.

The runner gives each test file a temporary `HOME` with a neutral Git identity, a temporary choco-pi profile, and an environment without the session variables that Pi exports, such as `PI_ROOT_SESSION_ID`. The result therefore does not depend on whether Pi started the shell, and nothing is written to your own profile.

A run without file names ends by naming what it left out:

- The tests of the formal-verify scripts in `tests/formal/`. They start Java and TLC and take longer than any other test file, and only a change to `formal/`, `profile/skills/formal-verify/` or `tests/formal/` can break them. For such a change run `pnpm test --formal`, which is `pnpm test` plus those files.
- The checks of the Synthetic model list against the live service. `SYNTHETIC_LIVE=1 pnpm test` adds them; run it after a change to the offline model list.

`tests/standalone-settings-seed.test.ts` starts the launcher with a shared compile cache. After a change to the launcher or the setup, run it once with `CHOCO_PI_TEST_COLD=1`, which does the full cold start.

`pnpm fmt:check` covers Markdown too. To run single files while working, name them, and bound the run (see [Hazards](#hazards)):

```sh
NODE_OPTIONS=--max-old-space-size=512 pnpm test --test-timeout=60000 tests/<file>.test.ts
```

Paths and quoted globs work for both groups. Do not run `node --test <file>` directly: it skips the temporary home and profile, so the test can read and change your own.

## By area

Unit tests cover logic. They cannot show that an extension loads in a real Pi, that a command reaches its handler, or what the terminal draws. The right column lists what has to be observed in a separate Pi process or another real run.

| You changed                                                                                                       | Focused tests                                                                                                        | Also needed                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Verdict blocks (`profile/extensions/lib/verdict-blocks.ts`)                                                       | `tests/verdict-blocks.test.ts`                                                                                       | Nothing beyond the focused tests.                                                                                                                                                                                    |
| Subagent runs, review and verification rounds, verdict recording (`packages/choco-pi-subagents`)                  | The package's `tests/`, including `verdict-record*.test.ts`, `review-rounds*.test.ts`, `verification-rounds.test.ts` | A test Pi with a scripted model and the package entry: launch a reviewer or verifier and read the `Verdict record:` line in its result. The [formal check](#formal-model-and-drift-check) when covered code changed. |
| `/diff` pane (`profile/extensions/diff`, `profile/extensions/lib/changes`)                                        | `tests/diff-*.test.ts`                                                                                               | A fullscreen test Pi driven through Rex: open the pane, capture the screen at several widths, including one too narrow for the pane.                                                                                 |
| `/review-assist` (`profile/extensions/review`)                                                                    | `tests/review-*.test.ts`                                                                                             | The same, with `/review-assist` on a scratch repository; check that records land in the scratch agent directory.                                                                                                     |
| ACP adapter (`packages/choco-pi-acp`)                                                                             | `pnpm --dir packages/choco-pi-acp test`                                                                              | The [real-Pi suites](#acp-real-pi-suites).                                                                                                                                                                           |
| Workflow skills, review policy, agent roles (`profile/skills`, `profile/review-policy.md`, `profile/agents`)      | `tests/workflow-policy.test.ts` (frontmatter rules and the example `choco-pi-review` and `choco-pi-verdict` blocks)  | None beyond the tests.                                                                                                                                                                                               |
| Code covered by a `formal/**/coverage.json`                                                                       | The model or property test the record names                                                                          | The [drift check](#formal-model-and-drift-check).                                                                                                                                                                    |
| Pi Roam plugin (`packages/choco-pi-roam`, `scripts/standalone/roam.ts`)                                           | `tests/standalone-roam.test.ts`, the package's `tests/`                                                              | The plugin in a real Pi Roam ([below](#pi-roam-plugin)).                                                                                                                                                             |
| The formal-verify scripts, the models, or their tests (`profile/skills/formal-verify`, `formal/`, `tests/formal`) | `pnpm test --formal`                                                                                                 | For a model, `check-all.ts --only <name>` with real TLC (see [below](#formal-model-and-drift-check)).                                                                                                                |

## Running a test Pi without credentials

Extension-host and TUI checks use a separate Pi process that cannot touch your own configuration and needs no model account.

1. **Scratch directories.** Make a scratch `HOME`, a scratch agent directory for `PI_CODING_AGENT_DIR`, a scratch `TMPDIR`, and a small Git repository to use as the working directory. In the agent directory, a `settings.json` with `"tuiMode": "fullscreen"` gives the fullscreen interface the diff pane needs, and `"lastChangelogVersion"` set to the Pi version marks that version as already seen, so Pi neither treats the start as a new install nor shows its changelog.
2. **A scripted model.** Write an extension that registers a provider with `pi.registerProvider` whose `streamSimple` comes from `createFauxCore` in `@earendil-works/pi-ai`, and answer each turn with scripted assistant messages and tool calls. `packages/choco-pi-subagents/tests/e2e-revival/faux-extension.ts` is a committed example. Nothing leaves the machine and nothing is billed.
3. **Explicit extensions.** Start Pi with `-ne` (no discovered or built-in extensions) and load only what the check needs with `-e <path>`: the scripted model and the worktree's own extension or package entry files. Add `-ns`, `-np`, and `-nc` to drop skills, prompt templates, and `AGENTS.md` files when the check does not need them, `--offline` to skip startup network calls, and `--no-session` when nothing should persist. Unset the five session variables that Pi exports, as in the command below, unless the check sets them on purpose.
4. **Drive it through Rex.** Start the command in a new Rex window (`rex window new -s <session> <name> -c <repo> --json -- sh -c '<command>'`), set the terminal size with `rex block call -s <session> -b <block> resize '{"columns":170,"rows":50}'`, type with `rex send`, press keys with `rex send-key`, and read the screen with `rex capture --trim`. Save every capture to a file and cite the file for each observation.
5. **Clean up.** Close every Rex window you opened and stop every Pi process you started.

A launch command has this shape:

```sh
env -u PI_ROOT_SESSION_ID -u PI_SCRATCH_DIR -u PI_SESSION_ID -u PI_CODING_AGENT -u PI_MANAGED_INSTALL_ROOT \
  HOME=<scratch>/home TMPDIR=<scratch>/tmp PI_CODING_AGENT_DIR=<scratch>/agent \
  pi -ne -e <scratch>/scripted-model.ts -e <worktree>/profile/extensions/diff/index.ts --offline --no-session
```

## ACP real-Pi suites

`pnpm --dir packages/choco-pi-acp test` uses a fake Pi. Three cases spawn a real one and are skipped unless `PI_ACP_REAL_PI=1` is set: one in `tests/component-rpc-lifecycle.test.ts`, one in `tests/component-real-pi-sensitive-content.test.ts`, and one in `tests/phase4-command-parity.test.ts`, which checks that `/status`, `/preferences`, `/agents`, `/btw`, and `/review-assist` settle against real Pi.

They need `pi` on `PATH`, or its path in `PI_ACP_PI_COMMAND`, an agent directory with the choco-pi profile, and at least one available model. `pnpm test` cannot provide them: it drops `PI_ACP_PI_COMMAND` and points Pi at an empty temporary profile. These files are therefore the exception that runs through `node --test`, with a scratch home of your own:

```sh
unset PI_ACP_PI_COMMAND $(env | grep -o '^CHOCO_PI_[A-Z0-9_]*')
mkdir -p <scratch>/home
npm run install:profile -- --agent-dir <scratch>/agent
PATH="$PWD/node_modules/.bin:$(dirname "$(node -p process.execPath)"):$PATH" \
  HOME=<scratch>/home PI_CODING_AGENT_DIR=<scratch>/agent \
  PI_CU_SOCKET_PATH=<scratch>/no-helper.sock \
  ANTHROPIC_API_KEY=placeholder PI_ACP_REAL_PI=1 \
  node --test packages/choco-pi-acp/tests/component-rpc-lifecycle.test.ts \
  packages/choco-pi-acp/tests/component-real-pi-sensitive-content.test.ts \
  packages/choco-pi-acp/tests/phase4-command-parity.test.ts
```

The first line matters in a shell started from a choco-pi session: that session exports `PI_ACP_PI_COMMAND` and `CHOCO_PI_*` variables that would make the suites test the installed choco-pi and write to its profile. `PATH` selects this checkout's Pi and a Node.js that does not depend on your home. Without a configured model the adapter refuses the session with "Authentication required"; the placeholder key is enough for `component-real-pi-sensitive-content.test.ts`, which sends no prompt to a model. `PI_CU_SOCKET_PATH` names a socket that does not exist, so Pi does not build and start the computer-use helper in the scratch home. The first start compiles the extensions and can come close to the test's 90-second limit on a busy machine.

The adapter starts Pi in RPC mode with this environment. [Zed command parity](zed-command-parity.md) records what these runs observed.

## Formal model and drift check

`formal/tla/subagent-run` models the subagent run lifecycle in `AgentManager` and is checked with [TLA-ts](https://tla-ts.com), a TypeScript port of the TLC model checker, through the `formal-verify` skill's wrapper. `formal/property/*` record which code the property tests `tests/prop-*.test.ts` cover. The first check applies when you change code a model covers; the second tells you whether you did.

```sh
node profile/skills/formal-verify/scripts/drift.ts affected --base <review base>
node profile/skills/formal-verify/scripts/drift.ts check
```

`affected` exits 3 when the changed files are covered, and `check` exits 3 when any covered entry changed since its record. Either way, re-run the artifact the record's `command` names, and only after it passes record the new hashes with `drift.ts update --file <coverage.json>`. The drift check compares text, so a pass says nothing about behaviour. A change that touches neither covered code nor `formal/` needs no model check; when one is needed, `check-all.ts --only <name>` runs the one model the record names instead of all of them.

The model check needs only `pnpm install`, which installs the `tla` version pinned in `package.json`:

```sh
node profile/skills/formal-verify/scripts/check-all.ts --only subagent-run
```

After changing that version, repeat the base model with real TLC and compare the verdicts and the number of distinct states. That needs Java 11 or newer and the pinned TLA+ tools, downloaded once into `formal/.tools/`, which Git ignores:

```sh
node profile/skills/formal-verify/scripts/tlc-setup.ts --dir formal/.tools
node profile/skills/formal-verify/scripts/tlc.ts check --checker tlc --tools-dir formal/.tools \
  --spec formal/tla/subagent-run/SubagentRun.tla --config formal/tla/subagent-run/SubagentRun.cfg
```

`check-all.ts` runs the base model and every mutation and exits 0 only when each expectation holds. A pass covers the model within its bounds, not the code. `pnpm test` does not run `tests/formal/tlc-run.test.ts`, and under `pnpm test --formal` that file skips its real-TLC cases when the jar or Java is missing, so a green test run does not prove the model was checked.

## Pi Roam plugin

`packages/choco-pi-roam` runs inside Pi Roam, never inside Pi. Its live checks use a private environment, separate from every installed profile, that `tests/live/roam-e2e.ts` owns: a choco-pi home, a home folder, the pinned Pi Roam, and its data, in `~/.choco-pi-roam-e2e` (mode `0700`; `CHOCO_PI_ROAM_E2E_ROOT` names another place).

```sh
node tests/live/roam-e2e.ts create    # make it, or refresh it from this checkout; keeps logins and sessions
node tests/live/roam-e2e.ts start     # start Pi Roam on 127.0.0.1:18899 with the plugin, and print the owner link
node tests/live/roam-e2e.ts choco-pi  # run choco-pi in it; arguments go to choco-pi
node tests/live/roam-e2e.ts stop
node tests/live/roam-e2e.ts delete    # stop it and delete everything, logins included
```

`tests/live/bridge.ts` in the package drives the real choco-pi through a real Pi Roam server in that environment. Without arguments it uses a scripted local model and needs no login. With a provider and a model it adds the checks only a real model can pass:

```sh
node packages/choco-pi-roam/tests/live/bridge.ts
node packages/choco-pi-roam/tests/live/bridge.ts anthropic <model>
```

- The profile installer links single files, such as `models.json`, into the checkout. `create` replaces those links with copies, because writing through one changes the tracked file.
- Pi Roam's own agent has no script. Sign in to the test Pi Roam, turn on every choco-pi switch, and check in a session on a throwaway repository with a local bare remote: a code search, a web search, a skill, a push answered No and then Yes, and a handed-over task declined and then allowed.
- Real-model checks need a person to sign in. Never copy `auth.json` into this environment: two copies of one OAuth login can sign each other out.
- `pi-roam stop` leaves terminals running by design. End them in Pi Roam before `stop`.

## Upgrading Pi

Pi and Pi Roam share one version, and a minor release can break either. `tests/workspace-policy.test.ts` fails while the plugin's range differs from `profile/extensions/lib/pi-target.ts`. With each Pi upgrade:

1. Confirm that `@earendil-works/pi-roam` is on npm at the new version.
2. Compare the two release tags in the Pi repository. Pi Roam has no changelog of its own: `git diff <old>..<new> -- apps/roam/src/api apps/roam/plugins/*/contract*.ts apps/roam/docs`.
3. Check every Pi Roam import of the plugin, Pi's RPC commands and events, and the Node.js version Pi Roam needs.
4. Move `packages/choco-pi-roam/roam-target.ts` and both ranges in its `package.json` together with Pi's.
5. Run the plugin's tests, then start a Pi Roam that has bridge sessions from the old version.
6. Run the real-model checks and record the result in the upgrade commit.

When Pi Roam breaks the plugin, hold back the plugin, not Pi: leave its supported range on the old version, where it refuses to load, and relax the policy test in the same commit with the reason.

## Hazards

- **Redirect `HOME`, not only `PI_CODING_AGENT_DIR`.** Some code resolves paths from the home directory regardless of the agent directory: the hooks package reads `~/.claude/settings.json` and `~/.agents/settings.json`, and choco-pi-lsp keeps its tools in `~/.choco-pi-lsp` unless `CHOCO_PI_LSP_HOME` is set. A test Pi with only the agent directory redirected still reads your hooks and writes into your real home. The standalone launcher (`bin/choco-pi`) sets `PI_CODING_AGENT_DIR` and `CHOCO_PI_LSP_HOME` under `CHOCO_PI_HOME`, but the hooks files still come from `HOME`.
- **Never pass a large object to `assert.equal`, `strictEqual`, or `deepEqual`.** When such an assertion fails, Node renders and diffs both whole object graphs; on this branch one such failure cost minutes of CPU and about 2.5 GB of memory. Compare a small derived value (an id, a count, a status) instead.
- **Bound every test run.** A test process can fail and then never exit, for example when a timer, child process, or session it opened outlives the failure. `--test-timeout` fails a stuck test but does not end the process, so run it under an outside time limit that kills the process and its children.
- **A test Pi writes to your clipboard.** Pi's fullscreen interface copies any mouse selection to the system clipboard (the `fullscreenCopyOnSelect` setting, on by default), so clicking or dragging in its window replaces what you had copied. Set it to `false` in the scratch `settings.json` or keep the mouse out of the window.

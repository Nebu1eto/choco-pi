# choco-pi

Runs choco-pi coding sessions in Pi Roam. The plugin is optional and in development: it is not part of the choco-pi
profile, and nothing installs it for you.

## Use

Under a new session's composer, press **Code with choco-pi** and pick a folder. Pi Roam makes a session there and opens
the choco-pi pane beside its chat. In any other session, open the pane from **+**. Only owners see it work.

You do not need a model login in Pi Roam for this: choco-pi uses its own. If the pane says choco-pi has no model, run
`choco-pi` in a terminal on that machine, use `/login`, and press **Restart** in the pane.

While choco-pi works, Enter sends a message it takes up right away, and **Send when it finishes** queues it. **Stop**
puts queued messages back into the field.

Type `/` for commands, prompt templates and skills. Below the field are the model, the effort, the context used, and a
menu with reports, summarizing, a new conversation, a restart, and **Continue in a terminal**. That last one stops
choco-pi here and gives you the command that opens the same conversation in a terminal. Close it there before you send
a message in the pane again.

A folder choco-pi does not trust says so. **Trust and restart** applies to this Pi Roam session only; it is
`choco-pi --approve`. To trust a folder everywhere, use `/trust` in a terminal.

### What differs from the terminal

| In the terminal                                        | In Pi Roam                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------------ |
| `/status`, `/context`, `/usage`                        | The same reports, as cards.                                        |
| `/compact`, `/name`, `/clear`, `/exit`, `/delete`      | Work. After `/delete`, start a new conversation.                   |
| Subagents, background shells, goals                    | Listed above the field, with **Stop** for subagents and shells.    |
| `/btw`                                                 | Answers in a notice; the side conversation cannot be opened.       |
| `/agents`                                              | The menus and forms work; lists and conversations need a terminal. |
| `/diff`                                                | A list of changed files. Pi Roam's Changes pane shows the content. |
| `/review-assist`                                       | Read-only; comments, decisions and submitting need a terminal.     |
| `/preferences`                                         | Shows the settings; changing them needs a terminal.                |
| `/login`, `/trust`, `/settings`, `/tree`, `/resume`    | Only in a terminal.                                                |
| Images in messages, themes, footer, keyboard shortcuts | Not available.                                                     |

## Pi Roam's own agent

The plugin can also give Pi Roam's own agent some of choco-pi's rules and tools. Open **Settings**, **Agent tools**,
**choco-pi**. Everything there is off until you turn it on, and the choco-pi pane needs none of it.

| Switch                    | What it does                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------- |
| Working rules             | Adds rules on scope, approval, evidence and commits to the agent's instructions.        |
| Ask before risky commands | Pushing, publishing, deploying and deleting for good wait for a person.                 |
| Code tools                | Finds symbols, references, structure and diagnostics on This device. They only read.    |
| Web tools                 | Searches the web and reads pages with your choco-pi settings and logins.                |
| Skills                    | choco-pi's writing and commit skills.                                                   |
| Hand work to choco-pi     | The agent proposes a task. It starts only when an owner allows it in the choco-pi pane. |

**Ask before risky commands** recognizes a command by its text. A script or an unusual spelling gets past it: it is a
safety net, not a sandbox.

Files Pi Roam's agent edits are not formatted or checked automatically, as choco-pi does for its own edits.

## Install

Start your Pi, then run one of these:

```sh
choco-pi self roam install
pi-roam plugin install <checkout>/packages/choco-pi-roam
```

`choco-pi self roam status` says whether the plugin is installed, and `choco-pi self roam remove` removes it.

## Versions

Pi and Pi Roam share one version, and minor releases can break plugins. The plugin supports the same range as
choco-pi's Pi and refuses to load on any other Pi Roam; the reason is in Pi Roam's server log (`pi-roam paths` names it).

Pi Roam 1.11.0 installs `marked-cjk-friendly` 0.1.4, which makes Elanor's Markdown show `**bold**` with its asterisks,
here and in Pi Roam's own chat. 0.1.3 does not.

## How it works

Each Pi Roam session can have one choco-pi session, in the folder the Pi Roam session works in. The server runs
`choco-pi --mode rpc` for it, with your choco-pi profile and logins. Only owners can use it, and only on This device.

- **One writer.** choco-pi records which processes have a session file open. A session open in Pi Roam cannot be opened
  in a terminal, and the reverse. Two terminals can still share one session, as before.
- **One process.** A new process starts only after the old one has ended: at a restart, a reload of the plugin and an
  upgrade.
- **Nothing is sent twice.** A message choco-pi did not confirm is reported, never repeated. A run cut short by a crash
  or a restart is shown as interrupted; the conversation continues where the session file ends.
- **Questions wait for a person**, unless choco-pi gave them a time limit.
- **Idle processes stop** after 10 minutes, never during a run, background work or an open question. The next message
  starts one again. Archiving the Pi Roam session also stops it.

Pi Roam stores only the link: the session, its folder, the path of the choco-pi session file and whether a run was
going on. The conversation stays in choco-pi's session file.

The code and web tools run in `choco-pi self tool-host --group code|web`, a process per folder that speaks JSON lines
and stops after 5 minutes without a call. The code group refuses operations that change files.

The `choco-pi` next to the plugin's folder runs, else the first on the `PATH` of Pi Roam's server. It needs
`choco-pi self setup`.

## Development

The package has no runtime dependencies: Pi Roam refuses imports of workspace packages, which live outside
`node_modules`. `@earendil-works/pi-roam` is a development dependency for its types and tests, and an optional peer.
Both are needed: with the optional peer alone, pnpm installs Pi Roam for every user. React and Elanor are there for their
types, at the versions Pi Roam ships; the page uses Pi Roam's own copies.

`rpc-process.ts` owns one process, `coding-session.ts` one session's state, `coding-host.ts` every session of a Pi, and
`coding-object.ts` what an owner's page may call. `transcript.ts` turns choco-pi's entries and events into the rows
`coding-pane.tsx` draws. `tests/fake-choco-pi.ts` stands in for choco-pi in the tests;
`tests/live/bridge.ts` runs the real one ([how](../../docs/verification-map.md#pi-roam-plugin)).

`worker.ts` is what runs beside Pi Roam's agent: `command-gate.ts` holds risky commands (`guard-rules.ts` names them),
`code-tools.ts` and `web-tools.ts` call the tool host, and `choco-tools.ts` has the skills and the handover.
`tools-server.ts` serves their settings and approvals; `proposals.ts` holds tasks that wait for an owner.

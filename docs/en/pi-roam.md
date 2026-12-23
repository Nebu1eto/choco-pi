# Use choco-pi in Pi Roam

[한국어](../ko/pi-roam.md)

[Pi Roam](https://github.com/earendil-works/pi) is Pi's app for working with agents in a browser. The optional `@choco-pi/roam` plugin does two things there: it runs full choco-pi sessions in a pane, and it can lend some of choco-pi's rules and tools to Pi Roam's own agent. The plugin is in development. Nothing installs it for you, and choco-pi does not need it.

## Install

You need a choco-pi installation that works in a terminal, and Pi Roam at the same version as choco-pi's Pi. Pi Roam itself needs Node.js 26.15.1 or newer. Start Pi Roam, then run:

```sh
choco-pi self roam install
```

`choco-pi self roam status` says whether the plugin is installed, and `choco-pi self roam remove` removes it. The plugin refuses to load on a Pi Roam version it does not support; the reason is in Pi Roam's server log, whose place `pi-roam paths` shows.

## Run choco-pi in a session

Under a new session's composer, press **Code with choco-pi** and pick a folder. In any other session, open the pane from **+**. The pane works for owners only, and choco-pi runs on This device.

choco-pi uses its own logins, so you need no model login in Pi Roam for this. If the pane says choco-pi has no model, run `choco-pi` in a terminal on that machine, use `/login`, and press **Restart** in the pane. Signing out of one does not sign you out of the other.

While choco-pi works, Enter sends a message it takes up right away, and **Send when it finishes** queues it. **Stop** puts queued messages back into the field. If choco-pi stops before it took a queued message, by a restart or a crash, the pane lists it as not sent, and **Put back** returns it to the field.

Type `/` for commands, prompt templates and skills. Below the field are the model, the effort, the context used, and a menu with reports, summarizing, a new conversation, a restart, and **Continue in a terminal**. That last one stops choco-pi in Pi Roam and gives you the command that opens the same conversation in a terminal. Close it there before you send a message in the pane again.

A conversation stays in the folder it began in. If you move the Pi Roam session to another folder, choco-pi takes no more messages until you start a new conversation there or move the session back.

A folder choco-pi does not trust says so. **Trust and restart** applies to this Pi Roam session only. To trust a folder everywhere, use `/trust` in a terminal.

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

## Give Pi Roam's agent choco-pi's rules and tools

Pi Roam has an agent of its own, which uses the models you signed in to in Pi Roam. Open **Settings**, **Agent tools**, **choco-pi** to choose what it gets from choco-pi. Every switch is off until you turn it on.

| Switch                    | What it does                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------- |
| Working rules             | Adds rules on scope, approval, evidence and commits to the agent's instructions.        |
| Ask before risky commands | Pushing, publishing, deploying and deleting for good wait for a person.                 |
| Code tools                | Finds symbols, references, structure and diagnostics on This device. They only read.    |
| Web tools                 | Searches the web and reads pages with your choco-pi settings and logins.                |
| Skills                    | choco-pi's writing and commit skills.                                                   |
| Hand work to choco-pi     | The agent proposes a task. It starts only when an owner allows it in the choco-pi pane. |

Two of the code tools, for syntax search and outlines, need [ast-grep](https://ast-grep.github.io/) installed on that machine; without it they say so.

**Ask before risky commands** recognizes a command by its text. A script or an unusual spelling gets past it: it is a safety net, not a sandbox.

Files Pi Roam's agent edits are not formatted or checked automatically, as choco-pi does for its own edits.

## Known problem

Pi Roam 1.11.0 shows `**bold**` with its asterisks, in the pane and in its own chat. The cause is `marked-cjk-friendly` 0.1.4, which it installs; 0.1.3 does not do this.

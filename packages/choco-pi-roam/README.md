# choco-pi

Runs choco-pi coding sessions in Pi Roam. The plugin is optional and in development: it is not part of the choco-pi
profile, and nothing installs it for you.

[Use choco-pi in Pi Roam](../../docs/en/pi-roam.md) ([한국어](../../docs/ko/pi-roam.md)) covers installing and using it. From a checkout,
`pi-roam plugin install <checkout>/packages/choco-pi-roam` installs it too.

## Versions

Pi and Pi Roam share one version, and minor releases can break plugins. The plugin supports the same range as
choco-pi's Pi and refuses to load on any other Pi Roam; the reason is in Pi Roam's server log (`pi-roam paths` names it).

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

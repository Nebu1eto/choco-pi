# choco-pi-agent-browser

Vendored choco-pi fork of [`pi-agent-browser-native`](https://github.com/fitchmultz/pi-agent-browser-native) 0.5.0. Pi loads `extensions/agent-browser/index.ts` directly; this package has no compilation or publication workflow.

The extension keeps `agent_browser` and, in standalone mode, the optional `agent_browser_web_search` companion. Integrated choco-pi mode gives the canonical `web_search` tool exclusive search discovery while this package contributes callable Brave and Exa API backends. It requires `agent-browser` as a separate executable on `PATH`; the CLI is not included. Source-verified compatibility profiles cover 0.34.0, 0.35.2, 0.36.0, 0.37.1, and 0.38.1; the live binary matrix remains a separate validation gate. Older, intermediate, malformed, and newer versions produce bounded advisory warnings rather than a blanket version failure; operations still fail when a concrete required safety capability is unavailable.

Run the read-only doctor with `node scripts/doctor.ts`. It performs side-effect-free version probes and source checks; it does not install, upgrade, launch, or contact a browser.

The wrapper binds discovery, version probing, scripts, QA, cleanup, and normal commands to one resolved executable fingerprint per invocation. Snapshot delta baselines are bounded and scoped by namespace, session, wrapper-owned tab/document generation, URL, and snapshot options; incompatible deltas receive at most one read-only full refresh. WebMCP parameters and detached invocation ownership, and recording video/contact-sheet destinations, are validated before execution.

An Electron app started with the `electron` action `launch` belongs to the session that started it. A fork or a subagent neither adopts nor closes it, and the `cleanup` action refuses a launch of another session. Clean it up from the session that started it, or quit the app.

Host-provided Pi packages, `@earendil-works/pi-schema`, and `typebox` (schema bridge only) are peer dependencies. See `VENDORED.md` for provenance and fork differences, and `AGENTS.md` before changing the fork.

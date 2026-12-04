export const ELECTRON_PROFILE_ISOLATION_NOTE =
  "Profile note: electron.launch starts an isolated temporary profile; it does not reuse the app's normal signed-in profile or attach to an already-running authenticated app.";
export const ELECTRON_EXISTING_AUTH_GUIDANCE =
  "For already-authenticated desktop app content, do not stop here: if host tools are allowed and the app is not running, launch the normal app with --remote-debugging-port=<port>, verify the port, then run agent_browser connect <port>; if it is already running without a debug port, ask before relaunching it.";
export const ELECTRON_PROFILE_ISOLATION_DETAILS = {
  attachesToAlreadyRunningApp: false,
  existingAuthenticatedAppGuidance: ELECTRON_EXISTING_AUTH_GUIDANCE,
  hostDebugLaunchExample:
    "macOS: open -a <App Name> --args --remote-debugging-port=9222 --remote-allow-origins='*'; then agent_browser connect 9222 with session_mode=fresh",
  isolatedLaunch: true,
  note: ELECTRON_PROFILE_ISOLATION_NOTE,
  reusesExistingSignedInProfile: false,
} as const;

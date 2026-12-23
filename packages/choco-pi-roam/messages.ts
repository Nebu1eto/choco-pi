import { type ChordError, invalid } from "@earendil-works/pi-roam/v1";
import { roamPlugin } from "./plugin.ts";

export const messages = roamPlugin.messages({
  en: {
    refused: (why: string) => why,
    title: "choco-pi",
    loading: "Loading…",
    ownersOnly: "Only owners of this Pi can use choco-pi here.",
    emptyTitle: "Code with choco-pi in this folder",
    emptyText:
      "It runs on This device with your choco-pi profile and logins, and can read and change files and run commands.",
    start: "Start choco-pi",
    startHere: "Code with choco-pi",
    placeholder: "Message choco-pi",
    send: "Send",
    steer: "Send now, while it works",
    after: "Send when it finishes",
    stopRun: "Stop",
    earlier: "Earlier messages",
    thinking: "Thinking",
    input: "Input",
    output: "Output",
    noOutput: "No output",
    toolRunning: "running",
    toolDone: "done",
    toolFailed: "failed",
    you: "You",
    statusStopped: "Asleep. Your next message wakes it.",
    statusStarting: "Starting…",
    statusReady: "Ready",
    statusRunning: "Working…",
    statusStopping: "Stopping…",
    statusCompacting: "Summarizing earlier messages…",
    background: (count: number) =>
      count === 1 ? "1 background task" : `${count} background tasks`,
    interrupted: "The last run was cut short. Nothing was sent again.",
    tryAgain: "Try again",
    restart: "Restart",
    signedOutTitle: "choco-pi has no model to use",
    signedOutText:
      "Sign in on this machine: run choco-pi in a terminal, use /login there, then restart choco-pi here.",
    queuedNow: "Goes in next",
    queuedAfter: "Goes in after this run",
    yes: "Yes",
    no: "No",
    cancel: "Cancel",
    answer: "Answer",
    dismiss: "Dismiss",
    question: "choco-pi asks",
    commands: "Commands",
    chooseModel: "Choose a model",
    effort: (level: string) => `Effort: ${level}`,
    contextUsed: (percent: number) => `${percent}% context`,
    more: "More",
    status: "Status",
    context: "Context",
    usage: "Usage",
    compact: "Summarize earlier messages",
    startNew: "New conversation",
    restartFull: "Restart choco-pi",
    handOff: "Continue in a terminal",
    handOffText:
      "choco-pi has stopped here. Run this in a terminal on this machine. Close it there before you send a message here.",
    openTerminals: "Open Terminals",
    copy: "Copy",
    goalActive: (objective: string) => `Goal: ${objective}`,
    goalPaused: (objective: string) => `Goal (paused): ${objective}`,
    stopWork: (label: string) => `Stop ${label}`,
    untrustedTitle: "This folder isn't trusted",
    untrustedText:
      "choco-pi skips its project settings, extensions, MCP servers, linters and tests. Trust it only if you know its content: they can run commands.",
    trust: "Trust and restart",
  },
});

export function refusal(why: string): ChordError {
  return invalid("args", `choco-pi: ${why}`, { message: messages.message("refused", why) });
}

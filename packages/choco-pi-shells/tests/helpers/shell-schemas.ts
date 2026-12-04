import {
  arr,
  bool,
  compile,
  lit,
  nullable,
  obj,
  oneOf,
  opt,
  str,
  type Static,
} from "@earendil-works/pi-schema";
import { finiteNum } from "@choco-pi/shared/value-guards";

const ShellStateSchema = oneOf(["running", "exited", "stopped", "failed"]);

const SignalSchema = oneOf([
  "SIGABRT",
  "SIGALRM",
  "SIGBUS",
  "SIGCHLD",
  "SIGCONT",
  "SIGFPE",
  "SIGHUP",
  "SIGILL",
  "SIGINT",
  "SIGIO",
  "SIGIOT",
  "SIGKILL",
  "SIGPIPE",
  "SIGPOLL",
  "SIGPROF",
  "SIGPWR",
  "SIGQUIT",
  "SIGSEGV",
  "SIGSTKFLT",
  "SIGSTOP",
  "SIGSYS",
  "SIGTERM",
  "SIGTRAP",
  "SIGTSTP",
  "SIGTTIN",
  "SIGTTOU",
  "SIGUNUSED",
  "SIGURG",
  "SIGUSR1",
  "SIGUSR2",
  "SIGVTALRM",
  "SIGWINCH",
  "SIGXCPU",
  "SIGXFSZ",
  "SIGBREAK",
  "SIGLOST",
  "SIGINFO",
]);

const ShellDetailsSchema = obj(
  {
    shellId: str(),
    ownerId: str(),
    name: opt(str()),
    command: str(),
    cwd: str(),
    state: ShellStateSchema,
    pid: opt(finiteNum()),
    exitCode: opt(finiteNum()),
    signal: opt(SignalSchema),
    error: opt(str()),
    startedAt: finiteNum(),
    endedAt: opt(finiteNum()),
    warnings: opt(arr(str())),
  },
  { open: true },
);

const StreamReadSchema = obj(
  {
    data: str(),
    startOffset: finiteNum(),
    nextOffset: finiteNum(),
    endOffset: finiteNum(),
    dropped: bool(),
  },
  { open: true },
);

const CompletionStreamSchema = obj(
  {
    tail: str(),
    startOffset: finiteNum(),
    nextOffset: finiteNum(),
    endOffset: finiteNum(),
    dropped: bool(),
  },
  { open: true },
);

const ShellCompletionDetailsSchema = obj(
  {
    shells: arr(
      obj(
        {
          shellId: str(),
          name: opt(str()),
          state: ShellStateSchema,
          exitCode: opt(finiteNum()),
          signal: opt(SignalSchema),
          error: opt(str()),
          stdout: CompletionStreamSchema,
          stderr: CompletionStreamSchema,
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);

const ShellLifecyclePayloadSchema = obj(
  {
    id: str(),
    name: nullable(str()),
    command: str(),
    cwd: str(),
    pid: nullable(finiteNum()),
    exitCode: nullable(finiteNum()),
    startedAt: finiteNum(),
    finishedAt: nullable(finiteNum()),
    toolCallId: nullable(str()),
    tailPath: nullable(str()),
  },
  { open: true },
);

const ToolResultSchema = obj(
  {
    content: arr(obj({ type: lit("text"), text: str() }, { open: true })),
    details: obj({}, { open: true }),
  },
  { open: true },
);

const DeliveryOptionsSchema = obj(
  { triggerTurn: opt(bool()), deliverAs: opt(str()) },
  { open: true },
);

export type ShellCompletionDetailsView = Static<typeof ShellCompletionDetailsSchema>;
export type ShellLifecyclePayloadView = Static<typeof ShellLifecyclePayloadSchema>;
export type ToolResultView = Static<typeof ToolResultSchema>;
export type DeliveryOptionsView = Static<typeof DeliveryOptionsSchema>;

export const isShellDetails = compile(ShellDetailsSchema).check;
export const isListDetails = compile(
  obj({ shells: arr(ShellDetailsSchema) }, { open: true }),
).check;
export const isReadDetails = compile(
  obj(
    { shell: ShellDetailsSchema, stdout: StreamReadSchema, stderr: StreamReadSchema },
    { open: true },
  ),
).check;
export const isErrorDetails = compile(obj({ error: str() }, { open: true })).check;
export const isShellCompletionDetails = compile(ShellCompletionDetailsSchema).check;
export const isShellLifecyclePayload = compile(ShellLifecyclePayloadSchema).check;
export const isToolResult = compile(ToolResultSchema).check;
export const isDeliveryOptions = compile(DeliveryOptionsSchema).check;

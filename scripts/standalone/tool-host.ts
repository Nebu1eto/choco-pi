import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { compile, lit, obj, oneOf, type Static, str, union } from "@earendil-works/pi-schema";

const APP = fileURLToPath(new URL("../..", import.meta.url));
const PROTOCOL = 1;

const GROUPS = {
  code: {
    extensions: ["packages/choco-pi-lsp"],
    tools: [
      "symbol_search",
      "ast_grep_search",
      "ast_grep_outline",
      "read_symbol",
      "read_enclosing",
      "module_report",
      "lsp_navigation",
      "lsp_diagnostics",
    ],
  },
  web: {
    extensions: [
      "packages/choco-pi-web-search",
      "packages/choco-pi-provider-synthetic",
      "profile/extensions/xai-search.ts",
    ],
    tools: ["web_search", "fetch_content", "get_search_content", "source_check"],
  },
} as const;
type Group = keyof typeof GROUPS;

const READING_OPERATIONS: ReadonlySet<string> = new Set([
  "definition",
  "type_definition",
  "declaration",
  "references",
  "hover",
  "signature_help",
  "document_symbol",
  "find_symbol",
  "workspace_symbol",
  "implementation",
  "prepare_call_hierarchy",
  "incoming_calls",
  "outgoing_calls",
  "workspace_diagnostics",
  "capabilities",
]);

const RequestSchema = union([
  obj({ type: lit("call"), id: str(), tool: str(), arguments: obj({}, { open: true }) }),
  obj({ type: lit("cancel"), id: str() }),
]);
const Request = compile(RequestSchema);
type Call = Extract<Static<typeof RequestSchema>, { type: "call" }>;
type Outgoing =
  | { readonly type: "ready"; readonly protocol: number; readonly tools: readonly string[] }
  | {
      readonly type: "result";
      readonly id: string;
      readonly text: string;
      readonly is_error: boolean;
    };
const Navigation = compile(obj({ operation: str() }, { open: true }));
const GroupName = compile(oneOf(["code", "web"]));

function send(record: Outgoing): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

async function openSession(group: Group): Promise<AgentSession> {
  const cwd = process.cwd();
  const agentDir = getAgentDir();
  const projectTrusted = new ProjectTrustStore(agentDir).get(cwd) === true;
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: GROUPS[group].extensions.map((file) => path.join(APP, file)),
  });
  await resourceLoader.reload();
  const [failed] = resourceLoader.getExtensions().errors;
  if (failed !== undefined) throw new Error(`${failed.path}: ${failed.error}`);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    settingsManager,
    resourceLoader,
    sessionManager: SessionManager.inMemory(cwd),
  });
  await session.bindExtensions({});
  session.setActiveToolsByName([...GROUPS[group].tools]);
  return session;
}

function refusal(call: Call): string | undefined {
  if (call.tool !== "lsp_navigation" || !Navigation.check(call.arguments)) return undefined;
  const { operation } = call.arguments;
  return READING_OPERATIONS.has(operation) ? undefined : `${operation} is not offered here`;
}

async function run(session: AgentSession, call: Call, signal: AbortSignal): Promise<void> {
  const answer = { type: "result", id: call.id } as const;
  const refused = refusal(call);
  const tool = session.agent.state.tools.find(({ name }) => name === call.tool);
  if (refused !== undefined || tool === undefined) {
    send({ ...answer, text: refused ?? `no tool named ${call.tool}`, is_error: true });
    return;
  }
  try {
    const { content, isError } = await tool.execute(call.id, call.arguments, signal);
    const text = content.map((part) => (part.type === "text" ? part.text : "[image]")).join("\n");
    send({ ...answer, text, is_error: isError === true });
  } catch (cause) {
    send({
      ...answer,
      text: cause instanceof Error ? cause.message : String(cause),
      is_error: true,
    });
  }
}

async function main(group: Group): Promise<void> {
  const session = await openSession(group);
  const calls = new Map<string, AbortController>();
  send({
    type: "ready",
    protocol: PROTOCOL,
    tools: session.agent.state.tools.map(({ name }) => name),
  });
  for await (const line of createInterface({ input: process.stdin })) {
    const request: unknown = JSON.parse(line);
    if (!Request.check(request)) throw new Error("the request is not one this tool host knows");
    if (request.type === "cancel") {
      calls.get(request.id)?.abort();
      continue;
    }
    const controller = new AbortController();
    calls.set(request.id, controller);
    void run(session, request, controller.signal).finally(() => calls.delete(request.id));
  }
  for (const controller of calls.values()) controller.abort();
  session.dispose();
}

const [flag, group] = process.argv.slice(2);
if (flag !== "--group" || !GroupName.check(group)) {
  process.stderr.write("Usage: choco-pi self tool-host --group code|web\n");
  process.exit(2);
}
await main(group);
process.exit(0);

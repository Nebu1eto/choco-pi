import type { ToolCall, TranscriptRow } from "./coding-view.ts";
import {
  argumentText,
  type RpcBlock,
  type RpcEntry,
  type RpcMessage,
  type TranscriptEvent,
} from "./rpc-protocol.ts";

const TEXT_MAX = 100_000;
const INPUT_MAX = 4_000;
const OUTPUT_MAX = 8_000;
const SUMMARY_MAX = 200;
const SUMMARY_FIELDS = [
  "description",
  "command",
  "cmd",
  "path",
  "file_path",
  "pattern",
  "query",
  "url",
  "prompt",
];
const NOTIFICATION = "-notification";
const CODE_DESCRIPTION = /^\/\/ @description: (.+)$|\bdescription: ?"([^"]+)"/m;

type Draft = { readonly start: number; readonly blocks: Map<number, number> };

function head(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : `…${text.slice(-max)}`;
}

function textOf(content: RpcMessage["content"]): string {
  if (content === undefined) return "";
  if (!Array.isArray(content)) return content;
  return content
    .map((block) => (block.type === "image" ? "[image]" : (block.text ?? "")))
    .filter((text) => text !== "")
    .join("\n");
}

function firstLine(text: string | undefined): string | undefined {
  return text
    ?.split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");
}

function codeSummary(code: string | undefined): string | undefined {
  const [, directive, field] = CODE_DESCRIPTION.exec(code ?? "") ?? [];
  return directive ?? field ?? firstLine(code);
}

function notificationSummary(text: string): string {
  const summary = /<summary>(.*?)<\/summary>/s.exec(text)?.[1];
  if (summary !== undefined) return summary;
  const shells = [...text.matchAll(/"(?:name|shell_id)":"([^"]+)","state":"([^"]+)"/g)];
  if (shells.length > 0) return shells.map(([, name, state]) => `${name} ${state}`).join(", ");
  return firstLine(text) ?? "";
}

function summaryOf(input: RpcBlock["arguments"]): string {
  for (const field of SUMMARY_FIELDS) {
    const line = firstLine(argumentText(input, field));
    if (line !== undefined) return head(line, SUMMARY_MAX);
  }
  return head(codeSummary(argumentText(input, "code")) ?? "", SUMMARY_MAX);
}

function inputOf(input: RpcBlock["arguments"]): string {
  const code = argumentText(input, "code") ?? argumentText(input, "command");
  return head(code ?? JSON.stringify(input ?? {}, null, 2), INPUT_MAX);
}

export class Transcript {
  #rows: TranscriptRow[] = [];
  #draft: Draft | undefined;
  readonly #tools = new Map<string, number>();

  get rows(): readonly TranscriptRow[] {
    return this.#rows;
  }

  load(entries: readonly RpcEntry[], leaf: string | null): void {
    this.#rows = [];
    this.#draft = undefined;
    this.#tools.clear();
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const branch: RpcEntry[] = [];
    for (let at = leaf; at !== null;) {
      const entry = byId.get(at);
      if (entry === undefined) break;
      byId.delete(at);
      branch.push(entry);
      at = entry.parentId;
    }
    for (const entry of branch.reverse()) this.#entry(entry);
    this.settle();
  }

  apply(event: TranscriptEvent): void {
    if (event.type === "message_start") this.#start(event.message);
    else if (event.type === "message_update") this.#update(event.assistantMessageEvent);
    else if (event.type === "message_end") this.#end(event.message);
    else if (event.type === "tool_execution_update")
      this.#result(event.toolCallId, textOf(event.partialResult.content), "running");
    else if (event.type === "tool_execution_end")
      this.#result(
        event.toolCallId,
        textOf(event.result.content),
        event.isError ? "failed" : "done",
      );
    else if (event.type === "compaction_end") this.#compacted(event.errorMessage);
  }

  settle(): void {
    this.#draft = undefined;
    for (const [at, row] of this.#rows.entries()) {
      const stopped = row.tool?.state === "running";
      if (!row.live && !stopped) continue;
      const tool =
        stopped && row.tool !== null ? { ...row.tool, state: "failed" as const } : row.tool;
      this.#rows[at] = { ...row, live: false, tool };
    }
  }

  #entry(entry: RpcEntry): void {
    if (entry.type === "message" && entry.message !== undefined) this.#message(entry.message);
    else if (entry.type === "custom_message") this.#message({ ...entry, role: "custom" });
    else if (entry.type === "compaction") this.#compacted(undefined);
    else if (entry.type === "branch_summary")
      this.#add("note", "The conversation continued from an earlier point.");
  }

  #start(message: RpcMessage): void {
    if (message.role === "assistant") this.#draft = { start: this.#rows.length, blocks: new Map() };
    else this.#message(message);
  }

  #update(
    event: Extract<TranscriptEvent, { type: "message_update" }>["assistantMessageEvent"],
  ): void {
    const draft = this.#draft;
    if (draft === undefined || event.contentIndex === undefined) return;
    const known = draft.blocks.get(event.contentIndex);
    if (known !== undefined) {
      const row = this.#rows[known];
      if (row === undefined || event.delta === undefined || row.kind === "tool") return;
      this.#rows[known] = { ...row, text: head(row.text + event.delta, TEXT_MAX) };
    } else if (event.type === "text_start") this.#open(draft, event.contentIndex, "answer");
    else if (event.type === "thinking_start") this.#open(draft, event.contentIndex, "thinking");
    else if (event.type === "toolcall_start") {
      const at = this.#rows.length;
      this.#tool({ type: "toolCall", id: event.id, name: event.toolName });
      draft.blocks.set(event.contentIndex, at);
    }
  }

  #open(draft: Draft, index: number, kind: "answer" | "thinking"): void {
    draft.blocks.set(index, this.#rows.length);
    this.#add(kind, "", null, true);
  }

  #end(message: RpcMessage): void {
    if (message.role !== "assistant") return;
    if (this.#draft !== undefined) this.#rows.length = this.#draft.start;
    this.#draft = undefined;
    this.#message(message);
  }

  #message(message: RpcMessage): void {
    if (message.role === "user") this.#add("user", textOf(message.content));
    else if (message.role === "assistant") this.#assistant(message);
    else if (message.role === "toolResult")
      this.#result(
        message.toolCallId ?? "",
        textOf(message.content),
        message.isError === true ? "failed" : "done",
      );
    else if (message.role === "custom" && message.display === true) this.#custom(message);
  }

  #custom({ customType = "", content }: RpcMessage): void {
    const text = textOf(content);
    if (!customType.endsWith(NOTIFICATION)) {
      this.#add("note", text);
      return;
    }
    this.#add("tool", "", {
      name: customType.slice(0, -NOTIFICATION.length).replaceAll("-", " "),
      summary: head(notificationSummary(text), SUMMARY_MAX),
      input: "",
      output: tail(text, OUTPUT_MAX),
      state: "done",
    });
  }

  #assistant(message: RpcMessage): void {
    const blocks = Array.isArray(message.content) ? message.content : [];
    for (const block of blocks) {
      if (block.type === "text" && block.text !== undefined && block.text.trim() !== "")
        this.#add("answer", block.text);
      else if (block.type === "thinking" && block.thinking !== undefined && block.thinking !== "")
        this.#add("thinking", block.thinking);
      else if (block.type === "toolCall") this.#tool(block);
    }
    if (message.stopReason === "error")
      this.#add("problem", message.errorMessage ?? "The model's answer failed.");
    else if (message.stopReason === "aborted") this.#add("note", "Interrupted.");
  }

  #tool(block: RpcBlock): void {
    if (block.id !== undefined) this.#tools.set(block.id, this.#rows.length);
    this.#add("tool", "", {
      name: block.name ?? "tool",
      summary: summaryOf(block.arguments),
      input: inputOf(block.arguments),
      output: "",
      state: "running",
    });
  }

  #result(id: string, output: string, state: ToolCall["state"]): void {
    const at = this.#tools.get(id);
    const row = at === undefined ? undefined : this.#rows[at];
    if (at === undefined || row?.tool === undefined || row.tool === null) return;
    this.#rows[at] = { ...row, tool: { ...row.tool, output: tail(output, OUTPUT_MAX), state } };
  }

  #compacted(problem: string | undefined): void {
    this.#add(
      problem === undefined ? "note" : "problem",
      problem ?? "Earlier messages were summarized to free up context.",
    );
  }

  #add(
    kind: TranscriptRow["kind"],
    text: string,
    tool: ToolCall | null = null,
    live = false,
  ): void {
    this.#rows.push({ at: this.#rows.length, kind, text: head(text, TEXT_MAX), tool, live });
  }
}

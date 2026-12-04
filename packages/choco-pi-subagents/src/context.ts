import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

interface ContentPart {
  type: string;
  text?: string;
}

export function extractText(content: readonly ContentPart[]): string {
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

type BranchEntry = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number];

type BranchMessage = Extract<BranchEntry, { type: "message" }>["message"];

function messageContextPart(msg: BranchMessage): string | undefined {
  if (msg.role === "user") {
    const text = Array.isArray(msg.content) ? extractText(msg.content) : msg.content;
    return text.trim() ? `[User]: ${text.trim()}` : undefined;
  }
  if (msg.role === "assistant") {
    const text = extractText(msg.content);
    return text.trim() ? `[Assistant]: ${text.trim()}` : undefined;
  }
  return undefined;
}

function contextPartOf(entry: BranchEntry): string | undefined {
  if (entry.type === "message") return messageContextPart(entry.message);
  if (entry.type === "compaction" && entry.summary) return `[Summary]: ${entry.summary}`;
  return undefined;
}

export function buildParentContext(ctx: ExtensionContext): string {
  const entries = ctx.sessionManager.getBranch();
  if (!entries || entries.length === 0) return "";

  const parts: string[] = [];

  for (const entry of entries) {
    const part = contextPartOf(entry);
    if (part !== undefined) parts.push(part);
  }

  if (parts.length === 0) return "";

  return `# Parent Conversation Context
The following is the conversation history from the parent session that spawned you.
Use this context to understand what has been discussed and decided so far.

${parts.join("\n\n")}

---
# Your Task (below)
`;
}

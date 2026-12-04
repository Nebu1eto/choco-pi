import { createHash } from "node:crypto";

export interface ContextInjectionMessage {
  role: string;
  content?: unknown;
  summary?: string;
}

export interface ContextInjectionRecord<Message> {
  index: number;
  baseLength: number;
  baseHash: string;
  messages: Message[];
}

interface InjectionState<Message> {
  baseLength: number;
  baseHash: string;
  batches: Array<{ index: number; messages: Message[] }>;
  recorded?: ContextInjectionRecord<Message>;
}

function contentHash(messages: readonly ContextInjectionMessage[]): string {
  const hash = createHash("sha256");
  for (const message of messages) {
    hash.update(
      JSON.stringify(
        message.summary !== undefined
          ? [message.role, message.content, message.summary]
          : [message.role, message.content],
      ),
    );
    hash.update("\n");
  }
  return hash.digest("hex");
}

function appendProjectedBatch<Message, Input>(
  result: Input[],
  messages: Message[],
  project: (message: Message) => Input | undefined,
): void {
  for (const candidate of structuredClone(messages)) {
    const projected = project(candidate);
    if (projected !== undefined) result.push(projected);
  }
}

export class ContextInjectionHistory<Message extends ContextInjectionMessage> {
  private readonly sessions = new Map<string, InjectionState<Message>>();

  clear(sessionId: string | undefined): void {
    if (sessionId) this.sessions.delete(sessionId);
  }

  has(sessionId: string | undefined): boolean {
    return sessionId !== undefined && this.sessions.has(sessionId);
  }

  takeRecorded(sessionId: string | undefined): ContextInjectionRecord<Message> | undefined {
    if (!sessionId) return undefined;
    const state = this.sessions.get(sessionId);
    const recorded = state?.recorded;
    if (state) state.recorded = undefined;
    return recorded;
  }

  restore(
    sessionId: string | undefined,
    messages: readonly ContextInjectionMessage[],
    records: readonly ContextInjectionRecord<Message>[],
  ): void {
    if (!sessionId || this.sessions.has(sessionId)) return;
    const batches: Array<{ index: number; messages: Message[] }> = [];
    let baseLength = 0;
    for (const record of records) {
      if (
        !Number.isInteger(record.index) ||
        !Number.isInteger(record.baseLength) ||
        record.index < 0 ||
        record.index > record.baseLength ||
        record.baseLength > messages.length ||
        record.messages.length === 0 ||
        contentHash(messages.slice(0, record.baseLength)) !== record.baseHash
      ) {
        continue;
      }
      batches.push({ index: record.index, messages: structuredClone([...record.messages]) });
      baseLength = Math.max(baseLength, record.baseLength);
    }
    if (batches.length === 0) return;
    batches.sort((left, right) => left.index - right.index);
    this.sessions.set(sessionId, {
      baseLength,
      baseHash: contentHash(messages.slice(0, baseLength)),
      batches,
    });
  }

  private resolveBatches(
    sessionId: string | undefined,
    messages: readonly ContextInjectionMessage[],
    additions: readonly Message[],
    beforeFinal: boolean,
  ): ReadonlyArray<{ index: number; messages: Message[] }> | undefined {
    const index = beforeFinal && messages.length > 0 ? messages.length - 1 : messages.length;
    if (!sessionId) {
      return additions.length === 0 ? undefined : [{ index, messages: [...additions] }];
    }
    let state = this.sessions.get(sessionId);
    if (
      state &&
      (messages.length < state.baseLength ||
        contentHash(messages.slice(0, state.baseLength)) !== state.baseHash)
    ) {
      this.sessions.delete(sessionId);
      state = undefined;
    }
    if (!state && additions.length === 0) return undefined;
    state ??= { baseLength: 0, baseHash: "", batches: [] };
    state.baseLength = messages.length;
    state.baseHash = contentHash(messages);
    if (additions.length > 0) {
      const batch = { index, messages: structuredClone([...additions]) };
      state.batches.push(batch);
      state.batches.sort((left, right) => left.index - right.index);
      state.recorded = {
        index,
        baseLength: state.baseLength,
        baseHash: state.baseHash,
        messages: structuredClone(batch.messages),
      };
    }
    this.sessions.set(sessionId, state);
    return state.batches;
  }

  apply(
    sessionId: string | undefined,
    messages: Message[],
    additions: Message[] = [],
    beforeFinal = false,
  ): Message[] {
    const batches = this.resolveBatches(sessionId, messages, additions, beforeFinal);
    if (!batches || batches.length === 0) return messages;
    const result: Message[] = [];
    let batchIndex = 0;
    for (let i = 0; i <= messages.length; i++) {
      for (let batch = batches[batchIndex]; batch?.index === i; batch = batches[batchIndex]) {
        result.push(...structuredClone(batch.messages));
        batchIndex++;
      }
      const message = messages[i];
      if (message !== undefined) result.push(message);
    }
    return result;
  }

  applyProjected<Input extends ContextInjectionMessage>(
    sessionId: string | undefined,
    messages: Input[],
    additions: Message[],
    project: (message: Message) => Input | undefined,
    beforeFinal = false,
  ): Input[] {
    const batches = this.resolveBatches(sessionId, messages, additions, beforeFinal);
    if (!batches || batches.length === 0) return messages;
    const result: Input[] = [];
    let batchIndex = 0;
    for (let i = 0; i <= messages.length; i++) {
      for (let batch = batches[batchIndex]; batch?.index === i; batch = batches[batchIndex]) {
        appendProjectedBatch(result, batch.messages, project);
        batchIndex++;
      }
      const message = messages[i];
      if (message !== undefined) result.push(message);
    }
    return result;
  }
}

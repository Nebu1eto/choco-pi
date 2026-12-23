import type { CodingGoal, CodingReport, CodingView } from "./coding-view.ts";
import { type ExtensionStatus, type RpcEntry, workEntry } from "./rpc-protocol.ts";

type Facts = Pick<CodingView, "work" | "goal" | "context" | "report" | "untrusted">;

export class SessionFacts {
  readonly #labels = new Map<string, string>();
  #work: Extract<ExtensionStatus, { kind: "work" }>["work"] = [];
  #goal: CodingGoal | null = null;
  #context: CodingView["context"] = null;
  #report: CodingReport | null = null;
  #untrusted = false;

  get view(): Facts {
    return {
      work: this.#work.map((item) => ({ ...item, label: this.#labels.get(item.id) ?? item.id })),
      goal: this.#goal,
      context: this.#context,
      report: this.#report,
      untrusted: this.#untrusted,
    };
  }

  get working(): number {
    return this.#work.length;
  }

  load(entries: readonly RpcEntry[]): void {
    this.#goal = null;
    this.#context = null;
    this.#report = null;
    for (const entry of entries) this.entry(entry);
  }

  entry(entry: RpcEntry): void {
    const fact = workEntry(entry);
    if (fact?.kind === "goal") this.#goal = fact.goal;
    else if (fact?.kind === "label") this.#labels.set(fact.id, fact.label);
  }

  status(status: ExtensionStatus, asked: boolean): boolean {
    if (status.kind === "work") this.#work = status.work;
    else if (status.kind === "trust") this.#untrusted = !status.trusted;
    else if (status.kind === "report") {
      this.#context = status.context ?? this.#context;
      if (!asked) return false;
      this.#report = status.report;
      return true;
    }
    return false;
  }

  stopped(): void {
    this.#work = [];
    this.#labels.clear();
  }
}

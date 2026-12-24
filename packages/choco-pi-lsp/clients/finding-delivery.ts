import type { AdvisoryProvenance } from "./advisory-provenance.ts";

export interface TurnEndMessage {
  content: string;
  sessionId?: string | undefined;
  provenance?: AdvisoryProvenance | undefined;
}

export function currentFindingKey({ occurrence }: { occurrence: number }): string {
  return `current:${occurrence}`;
}

export class FindingDelivery {
  private delivered: ReadonlySet<string> = new Set();
  private awaited: readonly string[] = [];
  private held: TurnEndMessage | undefined;

  get isAwaited(): boolean {
    return this.awaited.length > 0;
  }

  isDelivered(key: string): boolean {
    return this.delivered.has(key);
  }

  forgetResolved(current: ReadonlySet<string>): void {
    this.delivered = new Set([...this.delivered].filter((key) => current.has(key)));
  }

  expect(keys: readonly string[]): void {
    this.awaited = keys;
  }

  acknowledge(): void {
    this.delivered = new Set([...this.delivered, ...this.awaited]);
    this.awaited = [];
  }

  hold(message: TurnEndMessage | undefined): void {
    this.held = message;
  }

  takeHeld(): TurnEndMessage | undefined {
    const { held } = this;
    this.held = undefined;
    this.acknowledge();
    return held;
  }
}

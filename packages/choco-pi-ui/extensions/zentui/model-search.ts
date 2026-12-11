import { fuzzyFilter } from "@earendil-works/pi-tui";

export interface ModelChoice {
  provider: string;
  id: string;
  label?: string;
  rank?: number;
}

const RANK_SEARCH_PENALTY = 5;

export function modelChoiceValue(choice: ModelChoice): string {
  return `${choice.provider}/${choice.id}`;
}

function rankOrder(choice: ModelChoice): number {
  return choice.rank ?? Number.POSITIVE_INFINITY;
}

export function sortModelChoices(choices: readonly ModelChoice[]): ModelChoice[] {
  const unique = new Map<string, ModelChoice>();
  for (const choice of choices) {
    const value = modelChoiceValue(choice);
    if (!unique.has(value)) unique.set(value, choice);
  }
  return [...unique.values()].sort((left, right) => {
    const byProvider = left.provider.localeCompare(right.provider);
    if (byProvider !== 0) return byProvider;
    const leftRank = rankOrder(left);
    const rightRank = rankOrder(right);
    if (leftRank !== rightRank) return leftRank < rightRank ? -1 : 1;
    return left.id.localeCompare(right.id);
  });
}

function searchText(choice: ModelChoice): string {
  const { provider, id, label } = choice;
  return `${provider} ${provider}/${id} ${provider} ${id}${label ? ` ${label}` : ""}`;
}

function searchPenalty(choice: ModelChoice): number {
  return (choice.rank ?? 0) * RANK_SEARCH_PENALTY;
}

export function filterModelChoices(
  choices: readonly ModelChoice[],
  query: string,
): readonly ModelChoice[] {
  return fuzzyFilter([...choices], query, searchText, searchPenalty);
}

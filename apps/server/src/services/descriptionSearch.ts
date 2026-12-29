import { cardSays, excerptAround, readableDescription, searchWords, type DescriptionHit } from "@repo/contracts";
import type { Repos } from "../db/repos/index.ts";
import type { TaskRecord } from "../db/repos/tasks.ts";
import { assembleSummaries } from "./summaries.ts";

/** Kept with its record, as a search asks for all of them with every word typed. */
const readable = new WeakMap<TaskRecord, { text: string; lower: string }>();

function readableOf(record: TaskRecord): { text: string; lower: string } {
  let known = readable.get(record);
  if (!known) {
    const text = readableDescription(record.description ?? "");
    readable.set(record, (known = { text, lower: text.toLowerCase() }));
  }
  return known;
}

/**
 * The tasks that a search finds only with their descriptions: every word is in the description or on the card, and at
 * least one in the description alone. Those whose card says it all the page finds itself.
 */
export function searchDescriptions(repos: Repos, records: readonly TaskRecord[], search: string): DescriptionHit[] {
  const words = searchWords(search);
  if (words.length === 0) return [];
  const candidates = records.filter((record) => {
    const { lower } = readableOf(record);
    return lower !== "" && words.some((word) => lower.includes(word));
  });
  const summaries = assembleSummaries(repos, candidates);
  return candidates.flatMap((record) => {
    const { text, lower } = readableOf(record);
    const { summary } = summaries.get(record.id)!;
    const missing = words.filter((word) => !cardSays(summary, word));
    if (missing.length === 0 || !missing.every((word) => lower.includes(word))) return [];
    return [{ id: record.id, excerpt: excerptAround(text, missing[0]!) }];
  });
}

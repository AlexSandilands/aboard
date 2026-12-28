import type { GithubAppOutcome } from "@repo/contracts";
import { githubOutcomeNote } from "~/components/settings/githubApp.logic";

/** What GitHub's return says in the setup guide. That it worked is the screen itself; what didn't is as in Settings. */
export function githubNote(outcome: GithubAppOutcome, connected: boolean): { tone: "error"; text: string } | null {
  const { tone, text } = githubOutcomeNote(outcome);
  return tone === "error" && !connected ? { tone, text } : null;
}

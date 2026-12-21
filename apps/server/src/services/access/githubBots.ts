import { z } from "zod";
import { normalizeLogin } from "@repo/contracts";
import type { Core } from "../core.ts";

// The bot accounts of the GitHub Apps this server was ever connected to (ADR 0049). What Sail posted as one of them stays
// on the pull requests after Disconnect, and it must still take that for its own. Names only, never the app's key, so
// they are kept in plain settings, which outlive both the app and the cookie secret its key was sealed with.

export const GITHUB_BOTS_KEY = "githubBots";

const Stored = z.array(z.string());

export interface GithubBotsService {
  /** Their logins, without the `[bot]` GitHub writes after some of them (normalizeLogin). */
  list(): string[];
  /** Keeps one; one that is kept already changes nothing. */
  remember(login: string): void;
}

export function createGithubBotsService(core: Pick<Core, "server">): GithubBotsService {
  const list = () => Stored.safeParse(core.server.settings.get(GITHUB_BOTS_KEY)).data ?? [];
  return {
    list,
    remember(login) {
      const bot = normalizeLogin(login);
      core.server.write(() => {
        const kept = list();
        if (!kept.includes(bot)) core.server.settings.set(GITHUB_BOTS_KEY, [...kept, bot]);
      });
    },
  };
}

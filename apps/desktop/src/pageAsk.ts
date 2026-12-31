import { randomUUID } from "node:crypto";
import { APP_RESULTS, DesktopLeave, DesktopPageAnswer, type AppAnswer, type DesktopPageAsk } from "@repo/contracts";
import { refuse } from "./controlSocket.ts";

/** A page answers at once when it has loaded; one that is loading gets a moment. */
export const PAGE_ANSWER_MS = 5_000;

export interface PageAskDeps {
  /** Sends to the page on screen. False when that is no page of the server's, which has no look to change. */
  send: (asked: DesktopPageAsk) => boolean;
  waitMs?: number;
}

/** Asks the page on screen what only it knows (ADR 0062): its look, and what isn't saved. Matches its answers to what was asked. */
export function createPageAsk({ send, waitMs = PAGE_ANSWER_MS }: PageAskDeps) {
  const waiting = new Map<string, { asked: DesktopPageAsk; answer: (answer: DesktopPageAnswer["answer"]) => void }>();

  function ask(request: DesktopPageAsk["ask"]): Promise<AppAnswer> {
    const id = randomUUID();
    const asked: DesktopPageAsk = { id, ask: request, until: Date.now() + waitMs };
    return new Promise((resolve) => {
      const done = (answer: AppAnswer) => {
        clearTimeout(timer);
        waiting.delete(id);
        resolve(answer);
      };
      const timer = setTimeout(
        () =>
          done(
            refuse(
              "NO_ANSWER",
              "The board in the app's window didn't answer, so nothing changed. It may still be loading, or its server is older than this command.",
            ),
          ),
        waitMs,
      );
      const hear = (answer: DesktopPageAnswer["answer"]) => {
        if (!answer.ok) return done(refuse("REFUSED", answer.error));
        const schema = "args" in request ? APP_RESULTS[request.command] : DesktopLeave;
        const data = schema.safeParse(answer.data);
        done(
          data.success
            ? { ok: true, data: data.data }
            : refuse("NOT_UNDERSTOOD", "The app didn't understand its page's answer. Update the app and the server."),
        );
      };
      waiting.set(id, { asked, answer: hear });
      if (!send(asked)) {
        done(
          refuse(
            "NO_PAGE",
            "The app shows no board now, and its look is kept with the board's page. Open its window to see why, then try again.",
          ),
        );
      }
    });
  }

  /** An answer over the bridge. One nobody waits for any more is dropped. */
  function answered(value: unknown): void {
    const parsed = DesktopPageAnswer.safeParse(value);
    if (parsed.success) waiting.get(parsed.data.id)?.answer(parsed.data.answer);
  }

  /** Another page has loaded: what the one before it took with it is asked again. */
  function loaded(): void {
    for (const { asked } of waiting.values()) send(asked);
  }

  return { ask, answered, loaded };
}

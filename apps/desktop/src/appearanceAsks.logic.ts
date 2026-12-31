import type { DesktopAppearanceAnswer, DesktopAppearanceAsk, DesktopPageAnswer, DesktopPageAsk } from "@repo/contracts";

type Listener = (ask: DesktopAppearanceAsk) => DesktopAppearanceAnswer;

/** The preload's half of asking the page about its look: a page that is still loading gets the asks once it listens. */
export function createAppearanceAsks(answer: (answer: DesktopPageAnswer) => void, now: () => number = Date.now) {
  let listener: Listener | null = null;
  let waiting: DesktopPageAsk[] = [];

  function passOn({ id, ask, until }: DesktopPageAsk, to: Listener): void {
    // The command line has given up by now, and said that nothing changed.
    if (now() > until) return;
    let said: DesktopAppearanceAnswer;
    try {
      said = to(ask);
    } catch (error) {
      said = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    answer({ id, answer: said });
  }

  return {
    asked(ask: DesktopPageAsk): void {
      if (listener) passOn(ask, listener);
      // The app sends an ask again when a page has loaded, which can be the one that has it already.
      else if (!waiting.some(({ id }) => id === ask.id)) waiting.push(ask);
    },
    listen(to: Listener): () => void {
      listener = to;
      const asks = waiting;
      waiting = [];
      for (const ask of asks) passOn(ask, to);
      return () => {
        if (listener === to) listener = null;
      };
    },
  };
}

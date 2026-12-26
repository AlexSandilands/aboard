const GIVE_UP_AFTER = 20_000;

/**
 * For a form that was just sent and is answered with another page: nothing says when that one comes, and until then this
 * one has to look busy. True when the user came Back to this page, false when it is still here after a while, so that it
 * can be tried again. When the new page comes, this one is gone and nobody hears anything.
 */
export function stillHere(page: EventTarget = window): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (back: boolean) => {
      clearTimeout(timer);
      page.removeEventListener("pageshow", onShow);
      resolve(back);
    };
    const onShow = () => done(true);
    const timer = setTimeout(() => done(false), GIVE_UP_AFTER);
    page.addEventListener("pageshow", onShow);
  });
}

import { ListChecksIcon, XIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { SETUP_ITEMS, suggestsSetup } from "./setup.logic";
import { useResumeGuide, useSaveGuide, useSetup } from "./useSetupGuide";

const DISMISS = "Dismiss. The guide stays in Settings";

/**
 * In the board's top bar while much is missing, for someone who closed the guide or never saw it. The X is for good. The
 * narrowest phones have no room for it beside the filter and the search, so only the dots remind there.
 */
export function SetUpButton() {
  const setup = useSetup();
  const resume = useResumeGuide();
  const save = useSaveGuide();
  if (!setup || !suggestsSetup(setup.guide, setup.status)) return null;
  const left = setup.missing.filter((item) => item !== "backup").map((item) => SETUP_ITEMS[item].name);
  return (
    <span className="me-1 inline-flex max-[22rem]:hidden h-7 shrink-0 items-center rounded-md border border-primary/30 bg-primary/8 pe-0.5 text-xs font-medium">
      <button
        type="button"
        title={`Not set up yet: ${left.join(", ")}`}
        className="flex h-full cursor-pointer items-center gap-1.5 rounded-md ps-2 pe-1.5 text-foreground/90 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
        onClick={() => void resume(setup)}
      >
        <ListChecksIcon aria-hidden className="size-3.5 text-primary" />
        {setup.guide.path === null ? (
          "Set up"
        ) : (
          <>
            {/* The longer words would push the search off a phone. */}
            <span className="sm:hidden">Set up</span>
            <span className="max-sm:hidden">Finish setup</span>
          </>
        )}
      </button>
      <Button
        variant="ghost-muted"
        size="icon-micro"
        aria-label={DISMISS}
        title={DISMISS}
        onClick={() => save({ buttonDismissed: true })}
      >
        <XIcon />
      </Button>
    </span>
  );
}

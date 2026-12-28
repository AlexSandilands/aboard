import { ListChecksIcon, XIcon } from "lucide-react";
import { Button } from "~/components/ui/button";
import { SETUP_DISMISS, useSetUpSuggestion } from "./useSetupGuide";

/**
 * In the board's top bar while much is missing, for someone who closed the guide or never saw it. The X is for good. A
 * phone has it in the sidebar (`SidebarPhoneActions`).
 */
export function SetUpButton() {
  const suggestion = useSetUpSuggestion();
  if (!suggestion) return null;
  return (
    <span className="me-1 inline-flex h-7 shrink-0 items-center rounded-md border border-primary/30 bg-primary/8 pe-0.5 text-xs font-medium">
      <button
        type="button"
        title={suggestion.missing}
        className="flex h-full cursor-pointer items-center gap-1.5 rounded-md ps-2 pe-1.5 text-foreground/90 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
        onClick={suggestion.open}
      >
        <ListChecksIcon aria-hidden className="size-3.5 text-primary" />
        {suggestion.label}
      </button>
      <Button
        variant="ghost-muted"
        size="icon-micro"
        aria-label={SETUP_DISMISS}
        title={SETUP_DISMISS}
        onClick={suggestion.dismiss}
      >
        <XIcon />
      </Button>
    </span>
  );
}

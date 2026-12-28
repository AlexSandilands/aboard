import { InfoIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";

/**
 * Detail that matters but would crowd a row (setup steps, how something is matched), behind an info button next to
 * the row's title. Opens on hover, and on click or Enter, so it works from the keyboard and on touch.
 */
export function InfoHover({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={200}
        aria-label={label}
        className="inline-flex size-5 shrink-0 cursor-help items-center justify-center rounded-full text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <InfoIcon className="size-3.5" />
      </PopoverTrigger>
      <PopoverPopup side="top" className="max-w-80 text-xs leading-relaxed">
        {children}
      </PopoverPopup>
    </Popover>
  );
}

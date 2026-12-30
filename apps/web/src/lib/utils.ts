// Adapted from T3 Code (apps/web/src/lib/utils.ts), MIT — see NOTICE.
import { type CxOptions, cx } from "class-variance-authority";
import { extendTailwindMerge } from "tailwind-merge";

// The theme's extra font sizes (index.css). Unregistered, tailwind-merge reads
// text-2xs as a colour and drops it next to text-muted-foreground.
// The faint-* utilities (index.css) are colours of the board's own.
const faint = [(value: string) => /^\d+$/.test(value)];
const twMerge = extendTailwindMerge({
  extend: {
    theme: { text: ["2xs", "3xs", "4xs", "5xs"] },
    classGroups: {
      "text-color": [{ "text-faint": faint, "text-sidebar-faint": faint, "text-label-faint": faint }],
      "bg-color": [{ "bg-card-faint": faint, "bg-mark-faint": faint }],
    },
  },
});

export function cn(...inputs: CxOptions) {
  return twMerge(cx(inputs));
}

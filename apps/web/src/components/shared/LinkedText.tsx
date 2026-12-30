import { splitWebAddresses } from "@repo/contracts";
import { useMemo } from "react";

/**
 * Plain text somebody wrote, with its http and https addresses as links that open in a new tab. The address itself is
 * shown, so it is clear where a link goes. For Markdown text there is Markdown, which does this too.
 */
export function LinkedText({ children: text }: { children: string }) {
  const parts = useMemo(() => splitWebAddresses(text), [text]);
  return parts.map((part, index) =>
    part.address ? (
      <a
        // oxlint-disable-next-line react/no-array-index-key -- the parts have no other identity, and hold no state
        key={index}
        href={part.text}
        target="_blank"
        rel="noreferrer"
        // The padding makes the lines easier to tap without moving them.
        className="rounded-sm text-info-foreground outline-none wrap-anywhere hover:underline focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:py-1.5"
      >
        {part.text}
      </a>
    ) : (
      part.text
    ),
  );
}

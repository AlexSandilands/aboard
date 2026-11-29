import type { ProviderId } from "@repo/contracts";
import { Antigravity, ClaudeAI, CopilotCli, OpenAI, T3Code } from "~/components/handoff/providerIcons";
import { cn } from "~/lib/utils";

/** Each provider's mark. A Record, so a new provider fails typecheck until it has its own rather than another's. */
const PROVIDER_MARKS: Record<ProviderId, typeof ClaudeAI> = {
  "t3-code": T3Code,
  "claude-code": ClaudeAI,
  codex: OpenAI,
  "copilot-cli": CopilotCli,
  antigravity: Antigravity,
};

/** A provider's mark, sized for the list and the dialog. */
export function ProviderIcon({ id, className }: { id: ProviderId; className?: string }) {
  const Icon = PROVIDER_MARKS[id];
  return <Icon aria-hidden className={cn("size-4 shrink-0", className)} />;
}

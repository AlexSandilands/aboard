// "Ask an agent" on Settings → Sail, in the places it fits: to change an automation (its detail header) and to fix a
// failed run (Needs you, the run history). Each builds its prompt when the menu is used (see automationPrompts.ts).
import {
  changeAutomationPrompt,
  customAutomationId,
  fixRunPrompt,
  type SailAutomation,
  type SailRun,
  type CustomAutomation,
} from "@repo/contracts";
import { boardUrl } from "~/lib/boardAddress";
import { pastedMcpName } from "~/lib/serverRole";
import { AskAgentMenu } from "~/components/handoff/HandoffActions";
import { useCustomAutomations } from "~/state/customAutomations";

export function AskToChange({
  automation,
  custom,
  sentence,
}: {
  automation: Pick<SailAutomation, "key" | "title">;
  custom: CustomAutomation | null;
  sentence: string;
}) {
  return (
    <AskAgentMenu
      label={`Ask an agent to change ${automation.title}`}
      threadLabel={`Change ${automation.title}`}
      prompt={() =>
        changeAutomationPrompt({ boardUrl: boardUrl(), automation, custom, sentence, mcpName: pastedMcpName() })
      }
      triggerLabel="Ask an agent to change this"
    />
  );
}

/** Beside a failed run: "Ask an agent to fix". `task` is "#12 Title" when the run was on a task. */
export function AskToFix({
  run,
  automationTitle,
  task,
  variant = "ghost-muted",
  triggerLabel = "Ask an agent to fix",
  caret = false,
}: {
  run: SailRun;
  automationTitle: string;
  task: string | null;
  variant?: "ghost-muted" | "outline";
  /** The trigger's text; the menu's own label still names the failed run. */
  triggerLabel?: string;
  /** A ▾ after the text, beside other buttons. */
  caret?: boolean;
}) {
  const customs = useCustomAutomations().data;
  return (
    <AskAgentMenu
      label={`Ask an agent to fix the failed ${automationTitle} run`}
      threadLabel={`Fix the failed ${automationTitle} run`}
      prompt={() =>
        fixRunPrompt({
          boardUrl: boardUrl(),
          run,
          automation: { key: run.automation, title: automationTitle },
          custom: customs?.find((c) => c.id === customAutomationId(run.automation)) ?? null,
          task,
          mcpName: pastedMcpName(),
        })
      }
      projectId={run.projectId}
      writesCode
      variant={variant}
      triggerLabel={triggerLabel}
      caret={caret}
    />
  );
}

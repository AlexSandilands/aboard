import type { AgentHarness, TaskHold } from "@repo/contracts";
import { CopyIcon, SquareTerminalIcon } from "lucide-react";
import { Antigravity, ClaudeAI, CopilotCli, OpenAI, T3Code } from "~/components/handoff/providerIcons";
import { MenuItem } from "~/components/ui/menu";
import { cn } from "~/lib/utils";
import { handoffClis, heldHandoffClis, type HandoffCli } from "~/components/handoff/handoff.logic";
import { useFleet } from "~/state/fleet";
import { useAgentClis, useSettings } from "~/state/queries";
import type { SessionLink } from "./sessions.logic";
import { copyResumeCommand } from "./useSessionActions";
import { useReadOnly } from "~/state/connection";

/** Each harness's mark. A Record, so a new harness fails typecheck until it has its own rather than another's. */
const HARNESS_MARKS: Record<AgentHarness, typeof ClaudeAI> = {
  "claude-code": ClaudeAI,
  codex: OpenAI,
  "copilot-cli": CopilotCli,
  antigravity: Antigravity,
};

/** The harness's mark: Claude's logo, OpenAI's for Codex, Antigravity's, or the stand-in Copilot mark. */
export function HarnessIcon({ harness, className }: { harness: AgentHarness; className?: string }) {
  const Icon = HARNESS_MARKS[harness];
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", className)} />;
}

/** T3 Code's mark, sized like HarnessIcon. */
export function T3Icon({ className }: { className?: string }) {
  return <T3Code aria-hidden className={cn("size-3.5 shrink-0", className)} />;
}

/** The CLIs the hand-off menus offer a new session in (handoffClis). */
export function useHandoffClis(): AgentHarness[] {
  return handoffClis(useAgentClis().data, useSettings().data);
}

const NONE: HandoffCli[] = [];

/**
 * The CLIs a task's hand-off menu offers: for a task a machine holds (or one handed to a machine at launch, `hold` being
 * that machine) those its session would run there, each with why it can't open there when the machine's checks say so
 * (heldHandoffClis). None without a machine: the server has no CLI of its own. `machine` is that machine, for the menu to
 * point at its card.
 */
export function useTaskHandoffClis(task: { hold?: Pick<TaskHold, "machineId" | "machineName"> | null }): {
  clis: HandoffCli[];
  machine: { id: string; name: string } | null;
} {
  const held = task.hold ?? null;
  const settings = useSettings().data;
  const machines = useFleet(held !== null).data?.machines;
  if (!held) return { clis: NONE, machine: null };
  const machine = machines?.find((m) => m.id === held.machineId);
  return {
    clis: heldHandoffClis(settings, machine),
    machine: { id: held.machineId, name: machine?.name ?? held.machineName },
  };
}

/**
 * Open and copy, shared by the card chip and the panel row. There is no terminal here: a session on a machine is opened
 * there, in tmux, and forked by hand.
 */
export function SessionMenuItems({
  link,
  onOpen,
  includeOpen = true,
}: {
  link: SessionLink;
  onOpen: (mode: "resume" | "fork") => void;
  includeOpen?: boolean;
}) {
  const onMachine = link.ref.machine?.name ?? null;
  const readOnly = useReadOnly();
  return (
    <>
      {includeOpen && onMachine ? (
        <MenuItem disabled={readOnly} onClick={() => onOpen("resume")}>
          <SquareTerminalIcon />
          Open on {onMachine}
        </MenuItem>
      ) : null}
      <MenuItem disabled={readOnly} onClick={() => void copyResumeCommand(link.id)}>
        <CopyIcon />
        {onMachine && link.ref.tmux ? "Copy attach command" : "Copy resume command"}
      </MenuItem>
    </>
  );
}

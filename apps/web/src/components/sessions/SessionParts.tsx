import { canFork, type AgentHarness, type TaskHold } from "@repo/contracts";
import { CopyIcon, GitForkIcon, SquareTerminalIcon } from "lucide-react";
import { Antigravity, ClaudeAI, CopilotCli, OpenAI, T3Code } from "~/components/handoff/providerIcons";
import { MenuItem } from "~/components/ui/menu";
import { cn } from "~/lib/utils";
import { handoffClis, heldHandoffClis, type HandoffCli } from "~/components/handoff/handoff.logic";
import { useFleet } from "~/state/fleet";
import { useAgentClis, useInCloud, useSettings } from "~/state/queries";
import { harnessAvailable, type SessionLink } from "./sessions.logic";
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

/** Whether the harness's CLI can be started here: when it can't, a session can only be resumed by hand. */
export function useHarnessAvailable(harness: AgentHarness): boolean {
  return harnessAvailable(useAgentClis().data, harness);
}

/** The CLIs the hand-off menus offer a new session in (handoffClis). */
export function useHandoffClis(): AgentHarness[] {
  return handoffClis(useAgentClis().data, useSettings().data);
}

const ALWAYS: HandoffCli[] = [];

/**
 * The CLIs a task's hand-off menu offers: those installed here, or for a task a machine holds (or a Backlog task handed
 * to one at launch, `hold` being that machine) those its session would run there, each with why it can't open there
 * when the machine's checks say so (heldHandoffClis). `machine` is that machine, for the menu to point at its card.
 */
export function useTaskHandoffClis(task: {
  hold?: Pick<TaskHold, "machineId" | "machineName"> | null;
  /** A cloud board, whose sessions start only on a machine, by itself (heldHandoffClis). */
  inCloud?: boolean;
}): {
  clis: HandoffCli[];
  machine: { id: string; name: string } | null;
} {
  const held = task.hold ?? null;
  const settings = useSettings().data;
  const local = useHandoffClis();
  const machines = useFleet(held !== null).data?.machines;
  if (!held) {
    // A cloud board has no CLI of its own: without a machine there is nothing to start a session in.
    if (task.inCloud) return { clis: ALWAYS, machine: null };
    return { clis: local.length ? local.map((harness) => ({ harness, unavailable: null })) : ALWAYS, machine: null };
  }
  const machine = machines?.find((m) => m.id === held.machineId);
  return {
    clis: heldHandoffClis(settings, machine, undefined, { inCloud: task.inCloud ?? false }),
    machine: { id: held.machineId, name: machine?.name ?? held.machineName },
  };
}

/**
 * Open, fork (where the harness can) and copy, shared by the card chip and the panel row. Open and fork need the CLI
 * on this machine; copying the resume command doesn't.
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
  const here = useHarnessAvailable(link.ref.harness);
  const inCloud = useInCloud();
  // A cloud board has no terminal: a session on a machine is opened there, in tmux, and forked by hand.
  const onMachine = inCloud ? (link.ref.machine?.name ?? null) : null;
  const available = inCloud ? onMachine !== null : here;
  const readOnly = useReadOnly();
  return (
    <>
      {includeOpen && available ? (
        <MenuItem disabled={readOnly} onClick={() => onOpen("resume")}>
          <SquareTerminalIcon />
          {onMachine ? `Open on ${onMachine}` : "Open in terminal"}
        </MenuItem>
      ) : null}
      {available && !inCloud && canFork(link.ref.harness) ? (
        <MenuItem disabled={readOnly} onClick={() => onOpen("fork")}>
          <GitForkIcon />
          Fork in terminal
        </MenuItem>
      ) : null}
      <MenuItem disabled={readOnly} onClick={() => void copyResumeCommand(link.id)}>
        <CopyIcon />
        {onMachine && link.ref.tmux ? "Copy attach command" : "Copy resume command"}
      </MenuItem>
    </>
  );
}

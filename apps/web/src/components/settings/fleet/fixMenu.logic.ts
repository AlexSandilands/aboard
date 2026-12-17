import {
  fixOffer,
  fixPlan,
  type FixMode,
  type Machine,
  MachineFixId,
  type MachineFixProgress,
  type MachineReadinessView,
  type ReadinessRow,
  T3_LINKS_FIX,
  T3_LINKS_ITEM,
  T3_LINKS_REPAIR_DOES,
} from "@repo/contracts";

// The Fix menu on a check that needs the user (docs/features/fleet.md#fixing-from-the-board): one button
// with the best way to fix it, and a menu with every way, each saying what it does or why it can't.

export type FixChoice = FixMode | "copy";

export interface FixMenuItem {
  choice: FixChoice;
  label: string;
  /** What it does, or why it isn't offered. */
  hint: string;
  disabled: boolean;
}

export interface FixMenuView {
  /** The button: Fix, else Fix with agent, else Copy command; null when there is nothing to offer at all. */
  primary: FixMenuItem | null;
  items: FixMenuItem[];
}

/**
 * The fixes that are for a row's item. A row names one only while it needs fixing; once its check passes, it is found
 * by the check's id, so what fixed it still shows there.
 */
function rowFixIds(row: ReadinessRow): MachineFixId[] {
  if (row.fixId) return [row.fixId];
  if (row.id === T3_LINKS_ITEM) return [T3_LINKS_FIX];
  // Still needing the user with no fix of its own (a login in a browser): another row's fix isn't this one's.
  if (row.state === "missing" || row.state === "failing") return [];
  const tool = row.id.startsWith("cli:") ? row.id.slice(4) : row.id.startsWith("login:") ? row.id.slice(6) : row.id;
  const ids: string[] = [`install-${tool === "claude" ? "claude-code" : tool}`];
  if (row.id === "login:git" || row.id.startsWith("push:")) ids.push("gh-setup-git");
  return ids.flatMap((id) => MachineFixId.safeParse(id).data ?? []);
}

/** The last fix asked for this row's item, if any. */
export const fixFor = (row: ReadinessRow, fixes: readonly MachineFixProgress[]): MachineFixProgress | null => {
  const ids = rowFixIds(row);
  return fixes.find((f) => ids.includes(f.fix)) ?? null;
};

/** Why the board can't run the row's command itself. */
function commandOff(machine: Pick<Machine, "name" | "os">, row: ReadinessRow): string {
  if (!row.fixId) return "Only you can do this one";
  const plan = fixPlan(row.fixId, machine.os);
  if (plan.kind !== "yours") return "Not now";
  if (plan.reason === "sudo") return "Needs sudo: run it yourself";
  if (plan.reason === "windows") return `The board doesn't run commands on ${machine.name}`;
  return `${machine.name}'s package manager isn't known`;
}

/**
 * The menu for a row, or null where the board can't fix anything on the machine (an older runner, a login that
 * opens a browser), so the row keeps its command and Copy as before.
 */
export function fixMenu(
  machine: Parameters<typeof fixOffer>[0] & Pick<Machine, "name" | "os">,
  row: ReadinessRow,
  fixes: readonly MachineFixProgress[],
): FixMenuView | null {
  if (!row.fixId || !machine.fixes) return null;
  const last = fixFor(row, fixes);
  const offer = fixOffer(machine, row, last?.commandFailed ?? false);
  // The runner's own repair runs no command, so there is nothing for an agent to try or the user to copy.
  if (row.fixId === T3_LINKS_FIX) {
    const repair: FixMenuItem = {
      choice: "command",
      label: "Repair",
      hint: offer.repair ? T3_LINKS_REPAIR_DOES : "Not now",
      disabled: !offer.repair,
    };
    return { primary: repair.disabled ? null : repair, items: [repair] };
  }
  const fix: FixMenuItem = {
    choice: "command",
    label: "Fix",
    hint: offer.command ? `Runs ${offer.command} on ${machine.name}` : commandOff(machine, row),
    disabled: !offer.command,
  };
  const agent: FixMenuItem = {
    choice: "agent",
    label: "Fix with agent",
    hint: offer.agent
      ? `Claude Code on ${machine.name} tries it without sudo`
      : (offer.agentOff ?? (offer.command ? "Fix can do this one" : "Not offered for this one")),
    disabled: !offer.agent,
  };
  const items = [fix, agent];
  if (row.fix) items.push({ choice: "copy", label: "Copy command", hint: row.fix.command, disabled: false });
  // After a failed Fix the agent comes first: running the same command again would likely fail the same way.
  const failedFix = last?.commandFailed ?? false;
  const primary =
    (failedFix && !agent.disabled ? agent : null) ??
    items.find((item) => !item.disabled && item.choice !== "copy") ??
    items.find((item) => !item.disabled) ??
    null;
  return { primary, items };
}

/** How a fix that ran reads on its row. */
export interface FixStatusView {
  tone: "running" | "done" | "failed";
  text: string;
}

export function fixStatus(progress: MachineFixProgress): FixStatusView {
  if (progress.fix === T3_LINKS_FIX) {
    if (progress.state === "running") return { tone: "running", text: "Repairing…" };
    if (progress.state === "done") return { tone: "done", text: "Repaired" };
    const why = progress.error ? `: ${progress.error.charAt(0).toLowerCase()}${progress.error.slice(1)}` : "";
    return { tone: "failed", text: `Repair failed${why}` };
  }
  const who = progress.mode === "agent" ? "Claude Code" : "Fix";
  if (progress.state === "running") {
    return {
      tone: "running",
      text: progress.mode === "agent" ? "Claude Code is working on it…" : "Fixing…",
    };
  }
  // The board counts a fix whose check still fails as failed, so done means the check passes.
  if (progress.state === "done")
    return { tone: "done", text: progress.mode === "agent" ? "Claude Code fixed it" : "Fixed" };
  const why = progress.error ? `: ${progress.error.charAt(0).toLowerCase()}${progress.error.slice(1)}` : "";
  return { tone: "failed", text: `${who} failed${why}` };
}

/** The rows under Needs you: those missing or failing, and any fixed from here whose result is still shown. */
export function needsYou(view: MachineReadinessView, fixes: readonly MachineFixProgress[] | undefined): ReadinessRow[] {
  const missing = new Set(view.groups.flatMap((g) => g.missing.map((r) => r.id)));
  return view.groups.flatMap((g) => g.rows).filter((row) => missing.has(row.id) || fixFor(row, fixes ?? []) !== null);
}

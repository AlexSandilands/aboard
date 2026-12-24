import { MachineFixId, T3_LINKS_FIX, T3_LINKS_ITEM, type MachineFixProgress, type ReadinessRow } from "@repo/contracts";

// The fixes the board had a machine run (docs/features/fleet.md#fixing-from-the-board): which one is for a check, and
// how it reads there.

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

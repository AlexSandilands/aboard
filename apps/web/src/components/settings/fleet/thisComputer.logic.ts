import type { DesktopBridge, DesktopThisComputer, DesktopUseThisComputerResult, Machine } from "@repo/contracts";

// Use this computer on a Cortex's Cortex page, in the desktop app (docs/features/desktop.md#use-this-computer).

/** What the row shows. */
export type ThisComputerView =
  | { kind: "offer" }
  /** Asked, and joined: the Fleet doesn't list it yet. */
  | { kind: "joining" }
  /** This board's Fleet has it. */
  | { kind: "here"; machine: Machine }
  | { kind: "elsewhere"; board: string }
  | { kind: "stopped"; error: string };

/** The bridge's two methods, when the shell has both: a shell from before Use this computer has neither. */
export function thisComputerBridgeOf(bridge: DesktopBridge | null): {
  read: () => Promise<DesktopThisComputer>;
  join: (code: string) => Promise<DesktopUseThisComputerResult>;
} | null {
  if (!bridge?.getThisComputer || !bridge.useThisComputer) return null;
  return { read: () => bridge.getThisComputer!(), join: (code) => bridge.useThisComputer!(code) };
}

/**
 * Where this computer stands for the board on screen. A machine on this Fleet with the runner's install id is this
 * computer, whatever the board it says it works for is called; one that works for a board and isn't listed here works
 * for another, unless it has just joined this one.
 */
export function thisComputerView(
  computer: DesktopThisComputer,
  machines: readonly Machine[],
  justJoined: boolean,
): ThisComputerView {
  if (computer.status === "stopped")
    return { kind: "stopped", error: computer.error ?? "This computer's server isn't running." };
  const machine = computer.instanceId ? machines.find((m) => m.instanceId === computer.instanceId) : undefined;
  if (machine) return { kind: "here", machine };
  if (justJoined) return { kind: "joining" };
  if (computer.board) return { kind: "elsewhere", board: computer.board.name };
  return { kind: "offer" };
}

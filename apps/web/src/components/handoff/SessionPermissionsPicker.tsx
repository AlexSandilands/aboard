import { SESSION_PERMISSION_MODES, type AgentHarness, type SessionPermissions } from "@repo/contracts";
import { ShieldCheckIcon, ShieldOffIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";
import { cn } from "~/lib/utils";
import { useSessionPermissions } from "~/state/ui";
import { rememberedPermissions } from "./sessionLaunch.logic";
import { Chevron, ComposerControl } from "./T3LaunchPickers";

/** A CLI dialog's permissions: the last picked for the CLI to start with, and each pick remembered for next time. */
export function usePickedPermissions(harness: AgentHarness) {
  const remember = useSessionPermissions((s) => s.remember);
  // Read once: the dialog keeps its own pick, and another dialog's pick doesn't move it.
  const [permissions, setPermissions] = useState(() =>
    rememberedPermissions(useSessionPermissions.getState().byHarness, harness),
  );
  const pick = (next: SessionPermissions) => {
    setPermissions(next);
    remember(harness, next);
  };
  return [permissions, pick] as const;
}

/** The composer's permissions pill: the CLI's own settings, or Bypass in the warning colour. */
export function SessionPermissionsPicker({
  value,
  onChange,
}: {
  value: SessionPermissions;
  onChange: (permissions: SessionPermissions) => void;
}) {
  const current = SESSION_PERMISSION_MODES.find((m) => m.value === value) ?? SESSION_PERMISSION_MODES[0]!;
  const bypass = value === "bypass";
  return (
    <Menu>
      <MenuTrigger
        render={
          <ComposerControl
            aria-label="Permissions"
            title={current.description}
            className={cn(
              bypass && "bg-warning/12 text-warning-foreground hover:bg-warning/16 hover:text-warning-foreground",
            )}
          />
        }
      >
        {bypass ? <ShieldOffIcon className="text-warning-foreground" /> : <ShieldCheckIcon />}
        <span>{current.label}</span>
        <Chevron />
      </MenuTrigger>
      <MenuPopup align="start">
        <MenuRadioGroup value={value} onValueChange={(next: SessionPermissions) => onChange(next)}>
          {SESSION_PERMISSION_MODES.map((mode) => (
            <MenuRadioItem key={mode.value} value={mode.value} className="py-1.5">
              <span className={cn("block", mode.value === "bypass" && "text-warning-foreground")}>{mode.label}</span>
              <span className="block text-xs text-muted-foreground">{mode.description}</span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

/**
 * Under the composer when a bypassing session runs in the project's checkout, not a worktree of its own. A planning
 * session has no worktree to offer instead.
 */
export function BypassCheckoutHint({ planning = false }: { planning?: boolean }) {
  return (
    <p role="status" className="mt-2 flex items-start gap-1.5 px-1.5 text-xs leading-relaxed text-warning-foreground">
      <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>
        <span className="font-medium">Bypass in the project&apos;s checkout.</span>{" "}
        <span className="opacity-85">
          The session runs commands and edits without asking, right in the folder you work in.
          {planning ? " Planning always runs here." : " A new worktree keeps its changes apart."}
        </span>
      </span>
    </p>
  );
}

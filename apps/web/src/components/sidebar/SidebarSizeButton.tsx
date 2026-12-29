import { useShortcutLabel } from "~/components/layout/useKeybindings";
import { ContextMenu, ContextMenuPopup, ContextMenuTrigger } from "~/components/ui/context-menu";
import { MenuRadioGroup, MenuRadioItem, MenuShortcut } from "~/components/ui/menu";
import { topBarSidebarTrigger, SidebarTrigger, useSidebar } from "~/components/ui/sidebar";
import type { SidebarSize } from "~/components/ui/sidebarState";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";

const LABELS: Record<SidebarSize, string> = {
  full: "Shrink the sidebar to icons",
  rail: "Show the full sidebar",
  hidden: "Show the sidebar",
};

/**
 * The button that goes between the full sidebar and its rail, and brings a hidden one back. A right-click (or a long
 * press) lists the three sizes. On a phone it only opens and closes the sheet.
 */
export function SidebarSizeButton({ className }: { className?: string }) {
  const { isMobile, openMobile, size, setSize } = useSidebar();
  const toggleShortcut = useShortcutLabel("sidebar.toggle");
  const hideShortcut = useShortcutLabel("sidebar.hide");
  const label = isMobile ? (openMobile ? "Hide sidebar" : "Show the sidebar") : LABELS[size];
  const trigger = (
    <SidebarTrigger
      data-vt-left={size === "hidden" ? "" : undefined}
      variant="ghost-muted"
      size="icon-sm"
      aria-label={label}
      className={className}
    />
  );
  if (isMobile) return trigger;
  return (
    <ContextMenu>
      <Tooltip>
        <TooltipTrigger render={<ContextMenuTrigger render={trigger} />} />
        <TooltipPopup side={size === "rail" ? "right" : "bottom"}>
          {toggleShortcut ? `${label} (${toggleShortcut})` : label}
          <br />
          Right-click for all sizes
        </TooltipPopup>
      </Tooltip>
      <ContextMenuPopup className="min-w-52" finalFocus={() => topBarSidebarTrigger() ?? true}>
        <MenuRadioGroup value={size} onValueChange={(value: SidebarSize) => setSize(value)}>
          <SizeItem value="full" label="Full" shortcut={size === "full" ? null : toggleShortcut} />
          <SizeItem value="rail" label="Icons only" shortcut={size === "full" ? toggleShortcut : null} />
          <SizeItem value="hidden" label="Hidden" shortcut={size === "hidden" ? null : hideShortcut} />
        </MenuRadioGroup>
      </ContextMenuPopup>
    </ContextMenu>
  );
}

function SizeItem({ value, label, shortcut }: { value: SidebarSize; label: string; shortcut: string | null }) {
  return (
    <MenuRadioItem value={value} closeOnClick>
      <span className="flex items-center gap-4">
        {label}
        {shortcut ? <MenuShortcut>{shortcut}</MenuShortcut> : null}
      </span>
    </MenuRadioItem>
  );
}

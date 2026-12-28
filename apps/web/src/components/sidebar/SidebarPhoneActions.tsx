import { InboxIcon, PauseIcon, PlayIcon, TerminalIcon } from "lucide-react";
import { useNewGeneralTask } from "~/components/command/useNewGeneralTask";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { SidebarGroup, SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "~/components/ui/sidebar";
import { useSetSailPaused } from "~/state/mutations";
import { useSailOverview, useSailStatus } from "~/state/queries";
import { usePalette } from "~/state/ui";

/** What the board's top bar has on a computer and has no room for on a phone. */
export function SidebarPhoneActions() {
  const { isMobile, setOpenMobile } = useSidebar();
  if (!isMobile) return null;
  const leave = () => setOpenMobile(false);
  return (
    <SidebarGroup>
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton
            onClick={() => {
              leave();
              usePalette.getState().openPalette();
            }}
          >
            <TerminalIcon />
            <span>Search and commands</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
        <EditingControls hideWhenArchived>
          <NewGeneralTaskItem onDone={leave} />
          <PauseSailItem />
        </EditingControls>
      </SidebarMenu>
    </SidebarGroup>
  );
}

function NewGeneralTaskItem({ onDone }: { onDone: () => void }) {
  const newGeneralTask = useNewGeneralTask({ fromMenu: true });
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        onClick={() => {
          onDone();
          newGeneralTask.start();
        }}
      >
        <InboxIcon />
        <span>New general task</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** Pause Sail as a row (see `PauseSailButton`). Hidden while there are no automations to pause. */
function PauseSailItem() {
  const automations = useSailOverview().data?.automations.length ?? 0;
  const paused = useSailStatus()?.paused ?? false;
  const { mutate } = useSetSailPaused();
  if (!paused && automations === 0) return null;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton onClick={() => mutate(!paused)} className={paused ? "text-warning-foreground" : undefined}>
        {paused ? <PlayIcon /> : <PauseIcon />}
        <span>{paused ? "Sail paused · Resume" : "Pause Sail"}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

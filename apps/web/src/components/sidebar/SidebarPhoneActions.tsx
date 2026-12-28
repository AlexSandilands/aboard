import { InboxIcon, PauseIcon, PlayIcon, TerminalIcon } from "lucide-react";
import { useId } from "react";
import { useNewGeneralTask } from "~/components/command/useNewGeneralTask";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { usePauseSail } from "~/components/sail/usePauseSail";
import { SidebarGroup, SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "~/components/ui/sidebar";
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

/** Pause Sail as a row (see `PauseSailButton`), with what the button says in its tooltip in full: a phone has no hover. */
function PauseSailItem() {
  const { shown, paused, delivery, toggle } = usePauseSail();
  const deliveryId = useId();
  if (!shown) return null;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        onClick={toggle}
        aria-describedby={delivery ? deliveryId : undefined}
        className={paused ? "text-warning-foreground" : undefined}
      >
        {paused ? <PlayIcon /> : <PauseIcon />}
        <span>{paused ? "Sail paused · Resume" : "Pause Sail"}</span>
      </SidebarMenuButton>
      {delivery ? (
        <p id={deliveryId} className="px-2 pt-0.5 pb-1.5 text-sm text-warning-foreground">
          {delivery}
        </p>
      ) : null}
    </SidebarMenuItem>
  );
}

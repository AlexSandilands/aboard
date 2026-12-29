import { ListChecksIcon, PauseIcon, PlayIcon, SquarePenIcon, TerminalIcon, XIcon } from "lucide-react";
import { useId } from "react";
import { useAppliedProjectFilter } from "~/components/board/boardNavigation";
import { newTaskIntent } from "~/components/command/newTask.logic";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { usePauseSail } from "~/components/sail/usePauseSail";
import { SETUP_DISMISS, useSetUpSuggestion } from "~/components/setup/useSetupGuide";
import { Button } from "~/components/ui/button";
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
          <SetUpItem onDone={leave} />
          <NewTaskItem onDone={leave} />
          <PauseSailItem />
        </EditingControls>
      </SidebarMenu>
    </SidebarGroup>
  );
}

/** The setup guide as a row while much is missing (see `SetUpButton`), with its × for good. */
function SetUpItem({ onDone }: { onDone: () => void }) {
  const suggestion = useSetUpSuggestion();
  if (!suggestion) return null;
  return (
    <SidebarMenuItem className="flex items-center">
      <SidebarMenuButton
        title={suggestion.missing}
        className="min-w-0 flex-1"
        onClick={() => {
          onDone();
          suggestion.open();
        }}
      >
        <ListChecksIcon />
        <span>{suggestion.label}</span>
      </SidebarMenuButton>
      <Button variant="ghost-muted" size="icon" aria-label={SETUP_DISMISS} onClick={suggestion.dismiss}>
        <XIcon />
      </Button>
    </SidebarMenuItem>
  );
}

function NewTaskItem({ onDone }: { onDone: () => void }) {
  const projectFilter = useAppliedProjectFilter();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        onClick={() => {
          onDone();
          usePalette.getState().openPalette(newTaskIntent(projectFilter));
        }}
      >
        <SquarePenIcon />
        <span>New task</span>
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

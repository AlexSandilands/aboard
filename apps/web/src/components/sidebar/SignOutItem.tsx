import { SIGN_OUT_PATH } from "@repo/contracts";
import { LogOutIcon } from "lucide-react";
import { SidebarMenuButton, SidebarMenuItem } from "~/components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useOffline } from "~/state/connection";
import { useInCloud, useLetInLocally } from "~/state/queries";

/**
 * Signs this browser out of a cloud board; nothing on a board of this computer's own, or on a Cortex that lets this
 * computer in without signing in. A form rather than a request, as the server answers with a page that says so.
 */
export function SignOutItem() {
  const offline = useOffline();
  const inCloud = useInCloud();
  const letInLocally = useLetInLocally();
  // Not until the session says which: a button that then vanishes would be there to click on this computer.
  if (!inCloud || letInLocally !== false) return null;
  return (
    <SidebarMenuItem className="ms-auto shrink-0">
      <form method="post" action={SIGN_OUT_PATH}>
        <Tooltip>
          <TooltipTrigger
            render={
              <SidebarMenuButton type="submit" aria-label="Sign out" size="icon" disabled={offline}>
                <LogOutIcon />
              </SidebarMenuButton>
            }
          />
          <TooltipPopup side="top">Sign out</TooltipPopup>
        </Tooltip>
      </form>
    </SidebarMenuItem>
  );
}

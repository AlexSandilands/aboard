import { SIGN_OUT_PATH } from "@repo/contracts";
import { LogOutIcon } from "lucide-react";
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from "~/components/ui/sidebar";
import { Spinner } from "~/components/ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useSigningOut } from "~/hooks/useSigningOut";
import { useOffline } from "~/state/connection";
import { useLetInLocally } from "~/state/queries";

/**
 * Signs this browser out of the board; nothing on a Cortex that lets this computer in without signing in. A form rather
 * than a request, as the server answers with a page that says so.
 */
export function SignOutItem() {
  const offline = useOffline();
  const letInLocally = useLetInLocally();
  const { rail } = useSidebar();
  const { busy, onSubmit } = useSigningOut();
  // Not until the session says which: a button that then vanishes would be there to click on this computer.
  if (letInLocally !== false) return null;
  return (
    <SidebarMenuItem className={rail ? "shrink-0" : "ms-auto shrink-0"}>
      <form method="post" action={SIGN_OUT_PATH} onSubmit={onSubmit}>
        <Tooltip>
          <TooltipTrigger
            render={
              <SidebarMenuButton
                type="submit"
                aria-label="Sign out"
                size="icon"
                aria-busy={busy}
                disabled={offline || busy}
              >
                {busy ? <Spinner aria-label="Signing out" /> : <LogOutIcon />}
              </SidebarMenuButton>
            }
          />
          <TooltipPopup side={rail ? "right" : "top"}>Sign out</TooltipPopup>
        </Tooltip>
      </form>
    </SidebarMenuItem>
  );
}

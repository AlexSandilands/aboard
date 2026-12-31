// Adapted from T3 Code (apps/web/src/components/sidebar/SidebarChrome.tsx), MIT — see NOTICE.
import { ArrowLeftIcon, BarChart3Icon, MoonIcon, SettingsIcon, SunIcon } from "lucide-react";
import type { ReactNode } from "react";
import { SidebarFooter, SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "~/components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { useTheme } from "~/hooks/useTheme";
import { useManageAsks } from "~/state/queries";
import { StatusDot } from "~/components/settings/shell/settingsLayout";
import { useOpenSettings } from "~/components/settings/shell/settingsNavigation";
import { type SettingsMark, settingsMark } from "~/components/settings/shell/waiting.logic";
import { useNotSetUpPages, useProviderTrouble } from "~/components/setup/useSetupGuide";
import { useInSocial, useLeaveSocial } from "~/components/social/useSocialNavigation";
import { useOpenStats } from "~/components/stats/useOpenStats";
import { SignOutItem } from "./SignOutItem";

function SidebarUtilityItem({
  icon,
  label,
  mark = null,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  /** A dot on the icon, and what it stands for. */
  mark?: SettingsMark | null;
  onClick: () => void;
}) {
  const { rail } = useSidebar();
  return (
    <SidebarMenuItem className="shrink-0">
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton aria-label={mark ? `${label}: ${mark.label}` : label} onClick={onClick} size="icon">
              {icon}
              {mark ? (
                <StatusDot tone={mark.tone} label={mark.label} className="absolute top-1 right-1 size-1.5" />
              ) : null}
            </SidebarMenuButton>
          }
        />
        <TooltipPopup side={rail ? "right" : "top"}>{mark ? `${label}: ${mark.label}` : label}</TooltipPopup>
      </Tooltip>
    </SidebarMenuItem>
  );
}

/** Bottom row of the sidebar, a column on the rail: settings, stats and the light/dark theme flip; on the social page, just Back. */
export function SidebarFooterMenu() {
  const { resolvedTheme, setTheme } = useTheme();
  const openSettings = useOpenSettings();
  const openStats = useOpenStats();
  const notSetUp = useNotSetUpPages().size > 0;
  const trouble = useProviderTrouble();
  const asks = useManageAsks().length;
  const { isMobile, rail, setOpenMobile } = useSidebar();
  const leaveSocial = useLeaveSocial();
  const inSocial = useInSocial();
  const nextTheme = resolvedTheme === "dark" ? "light" : "dark";
  if (inSocial)
    return (
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              size={rail ? "icon" : "default"}
              aria-label={rail ? "Back" : undefined}
              onClick={() => {
                if (isMobile) setOpenMobile(false);
                leaveSocial();
              }}
            >
              <ArrowLeftIcon />
              {rail ? null : <span>Back</span>}
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    );
  return (
    <SidebarFooter>
      <SidebarMenu className={rail ? "items-center" : "flex-row items-center"}>
        <SidebarUtilityItem
          icon={<SettingsIcon />}
          label="Settings"
          mark={settingsMark({ asks, notSetUp, trouble })}
          onClick={() => openSettings()}
        />
        <SidebarUtilityItem icon={<BarChart3Icon />} label="Stats" onClick={() => void openStats()} />
        <SidebarUtilityItem
          icon={resolvedTheme === "dark" ? <SunIcon /> : <MoonIcon />}
          label={`Switch to ${nextTheme} theme`}
          onClick={() => setTheme(nextTheme)}
        />
        <SignOutItem />
      </SidebarMenu>
    </SidebarFooter>
  );
}

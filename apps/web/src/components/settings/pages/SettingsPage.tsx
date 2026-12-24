import { activeProviderIds, type AppSettings } from "@repo/contracts";
import { Navigate, useParams } from "@tanstack/react-router";
import { memo, type ReactNode } from "react";
import { SailAutomationsTab } from "~/components/sail/SailPage";
import { SailLimits } from "~/components/sail/SailSettingsSection";
import { DesktopAppSection } from "~/components/desktop/DesktopAppSection";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { NotificationsSection } from "~/components/notifications/NotificationsSection";
import { VersionAndSocial } from "~/components/social/SocialSettings";
import { desktopBridge } from "~/lib/desktopBridge";
import { useCanManage, useSessionInfo, useSettings, useSettingsSelect } from "~/state/queries";
import { CloudProvidersSection, selectProvidersSettings } from "../agents/CloudProvidersSection";
import { AskPage } from "../cortex/AskPage";
import { CortexPage } from "../cortex/CortexPage";
import { CustomHandoffsSection, selectHandoffsSettings } from "../agents/CustomHandoffsSection";
import { ModelsSection, selectModelsSettings } from "../agents/ModelsSection";
import { OperationsSection } from "../agents/OperationsSection";
import { SkillsSection } from "../agents/SkillsSection";
import { AppearanceSection } from "../theme/AppearanceSection";
import { RecentlyDeletedSection } from "../backup/RecentlyDeletedSection";
import { CloudBackupSection } from "../backup/CloudBackupSection";
import { GithubSection } from "../IntegrationsSections";
import { IssueImportSection } from "../IssueImportSection";
import { KeybindingsSection } from "../KeybindingsSection";
import { BoardsSection } from "../boards/BoardsSection";
import { DevicesSection } from "../devices/DevicesSection";
import { PlanSkillSection } from "../PlanSkillSection";
import { ReviewSettingsSection } from "../ReviewSettingsSection";
import { ManageNotice } from "../shell/ManageNotice";
import { SettingsScroller, SettingsTopBar } from "../shell/SettingsShell";
import { SettingsSubsection } from "../shell/settingsLayout";
import { SuggestionsSection } from "../SuggestionsSection";
import { isSettingsPage, pageInstead, type SettingsPageId } from "../shell/settingsNav.logic";
import { useSettingsSetup } from "../shell/useSettingsSetup";
import { TicketSystemsSection } from "../TicketSystemsSection";
import { ProjectSettingsPage } from "./ProjectSettingsPage";

/** Route component for `/settings/$page`: the page's sections in one scrolling column. */
export function SettingsPage() {
  const { page } = useParams({ from: "/_app/settings/$page" });
  const setup = useSettingsSetup();
  // The route redirects anything else; this only narrows the type.
  if (!isSettingsPage(page)) return null;
  const instead = pageInstead(page, setup);
  if (instead) return <Navigate to="/settings/$page" params={{ page: instead }} replace />;
  // Keyed so each page starts at its top.
  return <Page key={page} page={page} />;
}

function Page({ page }: { page: SettingsPageId }) {
  // Its top bar and scroller are around a dialog that outlives the project shown.
  if (page === "projects") return <ProjectSettingsPage />;
  // Its top bar has the Map and List switch.
  if (page === "cortex") return <CortexOrAsk />;
  return (
    <>
      <SettingsTopBar page={page} />
      <SettingsScroller>{pageContent(page)}</SettingsScroller>
    </>
  );
}

/** The Cortex page, which on a device that can't manage it only asks to (ADR 0051), until it is allowed. */
function CortexOrAsk() {
  const session = useSessionInfo().data;
  const manages = useCanManage();
  if (manages) return <CortexPage />;
  // Nothing until it is known which: the page would read what this device is refused.
  return session ? <AskPage session={session} /> : <SettingsTopBar page="cortex" />;
}

function pageContent(page: Exclude<SettingsPageId, "projects" | "cortex">): ReactNode {
  switch (page) {
    case "general":
      return (
        <EditingControls className="space-y-8">
          <SettingsSubsection id="board.notifications">
            <WithSettings>{(settings) => <NotificationsSection settings={settings} />}</WithSettings>
          </SettingsSubsection>
          {desktopBridge() ? (
            <SettingsSubsection id="board.desktop">
              <DesktopAppSection />
            </SettingsSubsection>
          ) : null}
          <WithSettings>{(settings) => <VersionAndSocial settings={settings} />}</WithSettings>
        </EditingControls>
      );
    case "appearance":
      return (
        <EditingControls className="space-y-8">
          <SettingsSubsection id="board.appearance">
            <AppearanceSection />
          </SettingsSubsection>
        </EditingControls>
      );
    case "keybindings":
      return (
        <EditingControls className="space-y-8">
          <WithSettings>{(settings) => <KeybindingsSection settings={settings} />}</WithSettings>
        </EditingControls>
      );
    case "tasks":
      return (
        <EditingControls className="space-y-8">
          <SettingsSubsection id="tasks.review">
            <WithSettings>{(settings) => <ReviewSettingsSection settings={settings} />}</WithSettings>
          </SettingsSubsection>
          <SettingsSubsection id="tasks.planning">
            <WithSettings>{(settings) => <PlanSkillSection settings={settings} />}</WithSettings>
          </SettingsSubsection>
          <WithSettings>{(settings) => <RecentlyDeletedSection settings={settings} />}</WithSettings>
        </EditingControls>
      );
    case "source-control":
      return (
        <EditingControls className="space-y-8">
          <SettingsSubsection id="integrations.github">
            <WithSettings>{(settings) => <GithubSection settings={settings} />}</WithSettings>
          </SettingsSubsection>
          <SettingsSubsection id="integrations.tickets">
            <WithSettings>{(settings) => <TicketSystemsSection settings={settings} />}</WithSettings>
          </SettingsSubsection>
          <WithSettings>{(settings) => <IssueImportSection settings={settings} />}</WithSettings>
        </EditingControls>
      );
    case "providers":
      return (
        <EditingControls className="space-y-8">
          <WithSettings>{() => <Providers />}</WithSettings>
        </EditingControls>
      );
    case "models":
      return (
        <EditingControls className="space-y-8">
          <WithSettings>
            {(settings) => (
              <>
                <Models />
                <OperationsSection blocked={activeProviderIds(settings).length === 0} />
              </>
            )}
          </WithSettings>
        </EditingControls>
      );
    case "skills":
      return (
        <EditingControls className="space-y-8">
          <SkillsSection />
          <SettingsSubsection id="tasks.suggestions">
            <SuggestionsSection />
          </SettingsSubsection>
        </EditingControls>
      );
    case "handoffs":
      return (
        <EditingControls className="space-y-8">
          <WithSettings>{() => <Handoffs />}</WithSettings>
        </EditingControls>
      );
    case "automations":
      // Mostly for reading: its parts switch off their own controls.
      return <SailAutomationsTab />;
    case "agent-controls":
      return (
        <>
          <ManageNotice>Its agent controls can only be read here.</ManageNotice>
          <EditingControls needsManage className="space-y-8">
            <SettingsSubsection id="sail.limits">
              <SailLimits />
            </SettingsSubsection>
          </EditingControls>
        </>
      );
    case "devices":
      return (
        <EditingControls ofServer className="space-y-8">
          <SettingsSubsection id="server.devices">
            <DevicesSection />
          </SettingsSubsection>
        </EditingControls>
      );
    case "boards":
      return (
        // An archived board is restored here.
        <EditingControls ofServer className="space-y-8">
          <SettingsSubsection id="server.boards">
            <BoardsSection />
          </SettingsSubsection>
        </EditingControls>
      );
    case "backups":
      return (
        <EditingControls className="space-y-8">
          <WithSettings>{(settings) => <CloudBackupSection settings={settings} />}</WithSettings>
        </EditingControls>
      );
  }
}

// Each reads only its own settings, so a change to another doesn't re-render its split card.
const Providers = memo(function Providers() {
  const settings = useSettingsSelect(selectProvidersSettings);
  return settings ? <CloudProvidersSection settings={settings} /> : null;
});

const Models = memo(function Models() {
  const settings = useSettingsSelect(selectModelsSettings);
  return settings ? <ModelsSection settings={settings} /> : null;
});

const Handoffs = memo(function Handoffs() {
  const settings = useSettingsSelect(selectHandoffsSettings);
  return settings ? <CustomHandoffsSection settings={settings} /> : null;
});

/** Renders once the app settings have loaded; until then a line saying so (or why they didn't). */
function WithSettings({ children }: { children: (settings: AppSettings) => ReactNode }) {
  const settings = useSettings();
  if (settings.data) return children(settings.data);
  return (
    <p className="px-3 text-sm text-muted-foreground sm:px-4">
      {settings.error ? settings.error.message : "Loading settings..."}
    </p>
  );
}

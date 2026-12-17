import type { AppSettings } from "@repo/contracts";
import { useParams } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { SailAutomationsTab } from "~/components/sail/SailPage";
import { DesktopAppSection } from "~/components/desktop/DesktopAppSection";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { NotificationsSection } from "~/components/notifications/NotificationsSection";
import { VersionAndSocial } from "~/components/social/SocialSettings";
import { desktopBridge } from "~/lib/desktopBridge";
import { useSettings } from "~/state/queries";
import { AgentsPage } from "../agents/AgentsPage";
import { AppearanceSection } from "../AppearanceSection";
import { ArchivedProjectsSection } from "../ArchivedProjectsSection";
import { RecentlyDeletedSection } from "../RecentlyDeletedSection";
import { CloudBackupSection } from "../CloudBackupSection";
import { GithubAppSection } from "../IntegrationsSections";
import { KeybindingsSection } from "../KeybindingsSection";
import { BoardsSection } from "../boards/BoardsSection";
import { BoardFilesSection } from "../boards/BoardFilesSection";
import { DevicesSection } from "../devices/DevicesSection";
import { FleetSection } from "../fleet/FleetSection";
import { NeedsRunnerSection } from "../NeedsRunnerSection";
import { MoveServerSection } from "../serverMove/MoveServerSection";
import { PlanSkillSection } from "../PlanSkillSection";
import { SettingsScroller, SettingsTopBar } from "../SettingsShell";
import { SettingsSubsection } from "../settingsLayout";
import { SuggestionsSection } from "../SuggestionsSection";
import { isSettingsGroup, type SettingsGroupId } from "../settingsNav.logic";
import { TemplatesSection } from "../TemplatesSection";
import { ModelPricesSection } from "../ModelPricesSection";
import { TicketSystemsSection } from "../TicketSystemsSection";
import { TimeZoneSection } from "../TimeZoneSection";
import { ProjectSettingsPage } from "./ProjectSettingsPage";

/** Route component for `/settings/$group`: the group's sections in one scrolling page. */
export function SettingsGroupPage() {
  const { group } = useParams({ from: "/_app/settings/$group" });
  // The route redirects anything else; this only narrows the type.
  if (!isSettingsGroup(group)) return null;
  // Keyed so each page starts at its top, with its own scroll-spy.
  return <GroupPage key={group} group={group} />;
}

function GroupPage({ group }: { group: SettingsGroupId }) {
  if (group === "project") return <ProjectSettingsPage />;
  return (
    <>
      <SettingsTopBar group={group} />
      <SettingsScroller>
        {group === "sail" ? (
          // Mostly for reading: its parts switch off their own controls.
          <SailAutomationsTab />
        ) : group === "integrations" ? (
          <IntegrationsContent />
        ) : (
          <EditingControls className="space-y-8">
            <GroupContent group={group} />
          </EditingControls>
        )}
      </SettingsScroller>
    </>
  );
}

function BoardBackupSection() {
  return <WithSettings>{(settings) => <CloudBackupSection settings={settings} />}</WithSettings>;
}

function GroupContent({ group }: { group: Exclude<SettingsGroupId, "project" | "sail" | "integrations"> }) {
  switch (group) {
    case "board":
      return (
        <>
          <SettingsSubsection id="board.appearance">
            <AppearanceSection />
          </SettingsSubsection>
          <SettingsSubsection id="board.notifications">
            <WithSettings>{(settings) => <NotificationsSection settings={settings} />}</WithSettings>
          </SettingsSubsection>
          <SettingsSubsection id="board.time-zone">
            <WithSettings>{(settings) => <TimeZoneSection settings={settings} />}</WithSettings>
          </SettingsSubsection>
          {desktopBridge() ? (
            <SettingsSubsection id="board.desktop">
              <DesktopAppSection />
            </SettingsSubsection>
          ) : null}
          <SettingsSubsection id="board.data">
            <BoardBackupSection />
            <ArchivedProjectsSection />
            <WithSettings>{(settings) => <RecentlyDeletedSection settings={settings} />}</WithSettings>
          </SettingsSubsection>
          <WithSettings>{(settings) => <VersionAndSocial settings={settings} />}</WithSettings>
        </>
      );
    case "keybindings":
      return <WithSettings>{(settings) => <KeybindingsSection settings={settings} />}</WithSettings>;
    case "tasks":
      return <TasksContent />;
    case "agents":
      return <AgentsContent />;
  }
}

function TasksContent() {
  return (
    <>
      <SettingsSubsection id="tasks.new-tasks">
        <TemplatesSection />
        <NeedsRunnerSection id="tasks.new-tasks.issue-import" title="Issue import">
          Paste a GitHub issue or milestone URL as a new task&apos;s title and it is imported as it is written, with no
          agent. A ticket needs a runner: an agent reads it through your own MCP server.
        </NeedsRunnerSection>
      </SettingsSubsection>
      <SettingsSubsection id="tasks.planning">
        <WithSettings>{(settings) => <PlanSkillSection settings={settings} />}</WithSettings>
      </SettingsSubsection>
      <SettingsSubsection id="tasks.review">
        <NeedsRunnerSection title="Local review">
          Needs a runner. A local review reads the changes in the project&apos;s folder, so the server opens none. Pull
          requests are reviewed on their host.
        </NeedsRunnerSection>
      </SettingsSubsection>
      <SettingsSubsection id="tasks.suggestions">
        <SuggestionsSection />
      </SettingsSubsection>
    </>
  );
}

function AgentsContent() {
  return <WithSettings>{(settings) => <AgentsPage settings={settings} />}</WithSettings>;
}

function IntegrationsContent() {
  return (
    <div className="space-y-8">
      <EditingControls className="space-y-8">
        <SettingsSubsection id="integrations.github">
          <WithSettings>{(settings) => <GithubAppSection settings={settings} />}</WithSettings>
        </SettingsSubsection>
        <SettingsSubsection id="integrations.tickets">
          <WithSettings>{(settings) => <TicketSystemsSection settings={settings} />}</WithSettings>
        </SettingsSubsection>
        <SettingsSubsection id="integrations.terminal">
          <NeedsRunnerSection title="Terminal">
            Needs a computer of yours. A session starts on the machine that has the task, in tmux, so there is no
            terminal to choose here: Copy command gives the line that attaches to it there.
          </NeedsRunnerSection>
        </SettingsSubsection>
        <SettingsSubsection id="integrations.fleet">
          <FleetSection />
        </SettingsSubsection>
      </EditingControls>
      {/* The server's, so they work on an archived board too: it is restored here. */}
      <EditingControls ofServer className="space-y-8">
        <SettingsSubsection id="integrations.devices">
          <DevicesSection />
        </SettingsSubsection>
        <SettingsSubsection id="integrations.boards">
          <BoardsSection />
          <BoardFilesSection />
        </SettingsSubsection>
        <SettingsSubsection id="integrations.server">
          <MoveServerSection />
        </SettingsSubsection>
      </EditingControls>
      <EditingControls className="space-y-8">
        <SettingsSubsection id="integrations.model-prices">
          <WithSettings>{(settings) => <ModelPricesSection settings={settings} />}</WithSettings>
        </SettingsSubsection>
      </EditingControls>
    </div>
  );
}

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

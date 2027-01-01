import { TICKET_SYSTEM_PRESETS, type AppSettings, type GithubStatus, type TicketSystem } from "@repo/contracts";
import { PlusIcon } from "lucide-react";
import { useRef, useState } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Badge } from "~/components/ui/badge";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { toastManager } from "~/components/ui/toast";
import { useGithubStatus } from "~/state/githubApp";
import { useUpdateSettings } from "~/state/mutations";
import { useSettingsNav } from "~/state/ui";
import {
  DetailBody,
  DetailHeader,
  DetailSection,
  SplitBack,
  SplitCard,
  SplitList,
  SplitListGroup,
  SplitListItem,
} from "../agents/SplitCard";
import { useSplitScroll } from "../agents/useSplitScroll";
import { githubDot, githubLine, githubRepositoryRow } from "../githubApp.logic";
import { GithubConnection } from "../GithubConnection";
import { GithubLink } from "../GithubParts";
import { StatusDot } from "../shell/settingsLayout";
import { trackerLine } from "../ticketPatterns.logic";
import {
  addTicketSystem,
  pickedSource,
  removeTicketSystem,
  updateTicketSystem,
  type PickedSource,
} from "../ticketSystems.logic";
import { SourceTile } from "./marks";
import { TrackerDetail } from "./TrackerDetail";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

/** What a link or the address asked the page to open at; GitHub sends its answer back in the address. */
function askedFor(): string {
  if (new URLSearchParams(window.location.search).has("github")) return "integrations.github";
  return useSettingsNav.getState().scrollTarget?.id ?? decodeURIComponent(window.location.hash.slice(1));
}

/** Settings › Source control & issues: GitHub and the issue trackers in one list, and the picked one's settings. */
export function SourceControlCard({ settings }: { settings: AppSettings }) {
  const systems = settings.ticketSystems;
  const status = useGithubStatus().data;
  const updateSettings = useUpdateSettings();
  // On a phone, one at a time: the list while nothing is picked.
  const [picked, setPicked] = useState(() => pickedSource(askedFor()));
  const target = useSettingsNav((s) => s.scrollTarget);
  const [answered, setAnswered] = useState(target?.nonce);
  if (target && target.nonce !== answered) {
    setAnswered(target.nonce);
    setPicked(pickedSource(target.id));
  }
  const system = (picked?.kind === "tracker" && systems.find((s) => s.id === picked.id)) || null;
  const opened = system !== null || picked?.kind === "github";
  const list = useRef<HTMLDivElement>(null);
  const keepPlace = useSplitScroll(list, opened);
  const pick = (source: PickedSource) => {
    keepPlace();
    setPicked(source);
  };
  const back = () => setPicked(null);

  const save = (next: TicketSystem[], onSuccess?: () => void) =>
    updateSettings.mutate(
      { ticketSystems: next },
      {
        onSuccess,
        onError: (error) =>
          toastManager.add({ type: "error", title: "Couldn't save the issue trackers", description: error.message }),
      },
    );
  const add = (preset: (typeof TICKET_SYSTEM_PRESETS)[number] | null) => {
    const next = addTicketSystem(systems, preset);
    save(next);
    pick({ kind: "tracker", id: next.at(-1)!.id });
  };
  const dot = githubDot(status);
  return (
    <SplitCard
      detailOpen={opened}
      list={
        <div ref={list}>
          <SplitList label="Source control and issues">
            <SplitListGroup label="Source control">
              <SplitListItem
                icon={<SourceTile kind="github" />}
                title="GitHub"
                subtitle={githubLine(status)}
                selected={!system}
                onSelect={() => pick({ kind: "github" })}
                trailing={<StatusDot tone={dot.tone} label={dot.label} />}
              />
            </SplitListGroup>
            <SplitListGroup id="integrations.tickets" label="Issue trackers">
              {systems.map((s) => (
                <SplitListItem
                  key={s.id}
                  id={`integrations.tickets.system-${s.id}`}
                  icon={<SourceTile kind="tracker" />}
                  title={s.name}
                  subtitle={trackerLine(s)}
                  selected={s.id === system?.id}
                  onSelect={() => pick({ kind: "tracker", id: s.id })}
                />
              ))}
            </SplitListGroup>
            <EditingControls className="shrink-0">
              <Menu>
                <MenuTrigger className="flex w-full cursor-pointer items-center gap-3 px-3 py-3 text-left text-sm text-muted-foreground transition-colors outline-none hover:bg-muted/25 hover:text-foreground focus-visible:bg-muted/25 disabled:cursor-default disabled:opacity-64 sm:px-4">
                  <PlusIcon className="size-4 shrink-0" />
                  Add issue tracker
                </MenuTrigger>
                <MenuPopup align="start">
                  {TICKET_SYSTEM_PRESETS.map((preset) => (
                    <MenuItem key={preset.label} onClick={() => add(preset)}>
                      {preset.label}
                    </MenuItem>
                  ))}
                  <MenuSeparator />
                  <MenuItem onClick={() => add(null)}>Another one</MenuItem>
                </MenuPopup>
              </Menu>
            </EditingControls>
          </SplitList>
        </div>
      }
    >
      {system ? (
        <TrackerDetail
          key={system.id}
          system={system}
          settings={settings}
          onBack={back}
          onPatch={(change) => {
            const result = updateTicketSystem(systems, system.id, change);
            if ("error" in result) toastManager.add({ type: "error", title: "Not saved", description: result.error });
            else save(result.systems);
          }}
          onRemove={() => save(removeTicketSystem(systems, system.id), back)}
        />
      ) : (
        <GithubDetail settings={settings} status={status} onBack={back} />
      )}
    </SplitCard>
  );
}

function GithubDetail({
  settings,
  status,
  onBack,
}: {
  settings: AppSettings;
  status: GithubStatus | undefined;
  onBack: () => void;
}) {
  const app = status?.app.state === "connected" ? status.app : null;
  return (
    <div id={"integrations.github" satisfies SettingId}>
      <DetailBody>
        <SplitBack label="Source control & issues" onBack={onBack} />
        <EditingControls>
          <DetailHeader
            icon={<SourceTile kind="github" large />}
            title="GitHub"
            subtitle="Reads your pull requests and issues, and merges when you say so."
          />
          <GithubConnection settings={settings} />
          {app && app.repositories.length > 0 ? (
            <DetailSection title="Repositories">
              {app.repositories.map((repo) => {
                const row = githubRepositoryRow(repo);
                return (
                  <div
                    key={repo.repository}
                    id={`integrations.github.repo-${repo.repository}` satisfies SettingId}
                    className="flex min-h-10 items-center justify-between gap-3 px-3 py-2 sm:px-4"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm text-foreground">{repo.repository}</span>
                      {/* What is as it should be needs no words. */}
                      {row.badge.variant === "success" ? null : (
                        <span className="block text-xs text-muted-foreground">{row.description}</span>
                      )}
                    </span>
                    <span className="flex shrink-0 items-center gap-2">
                      {row.install ? <GithubLink href={app.app.installUrl} label="Install" /> : null}
                      <Badge variant={row.badge.variant}>{row.badge.text}</Badge>
                    </span>
                  </div>
                );
              })}
            </DetailSection>
          ) : null}
        </EditingControls>
      </DetailBody>
    </div>
  );
}

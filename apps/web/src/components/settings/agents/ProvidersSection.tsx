// Settings › Providers: the providers down the left with their switches, and everything about the picked one on the
// right: its command, sign-in or pairing on each machine, its board access, and where the app offers it.
import { type AppSettings, OFFERED_PROVIDERS, PARTS_ON_CONNECT, type ProviderId, PROVIDERS } from "@repo/contracts";
import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { cn } from "~/lib/utils";
import {
  machineAnchor,
  useBoardAccess,
  useCheckMachineReadiness,
  useConnectMachineT3,
  useFleet,
  useMachineProviders,
  useRescanMachineProviders,
  useSetMachineCliPath,
} from "~/state/fleet";
import { useUpdateProviders, useUpdateSettings } from "~/state/mutations";
import { useSkillSync } from "~/state/skills";
import { useSettingsNav } from "~/state/ui";
import { PairingHelp } from "../cortex/ConnectT3Dialog";
import { asSentence } from "../fleet/fleet.logic";
import { useThisComputerInstanceId } from "../fleet/thisComputer";
import { cliPathRowId, patchProvider, providerNotes, withProvider } from "../providers.logic";
import { BlurInput } from "../shell/BlurInput";
import { CardHeading } from "~/components/shared/CardGroup";
import { InfoHover } from "~/components/shared/InfoHover";
import {
  CommandSnippet,
  SETTINGS_TEXT_WIDTH,
  SettingsLink,
  SettingsNote,
  SettingsRow,
  StatusDot,
} from "../shell/settingsLayout";
import { isProviderItem, isProviderMachineRow, providerOfTarget } from "../shell/settingsNav.logic";
import { BoardAccess, StatusText } from "./BoardAccess";
import { orderFleet } from "./machineProviders.logic";
import { ProviderIcon } from "./ProviderIcon";
import { MachineRows, MachineRowsTools } from "./MachineRows";
import { NO_ROW_SEARCH, type RowSearch } from "./machineRows.logic";
import {
  boardSkills,
  firstProvider,
  headingLine,
  listLine,
  offLine,
  type Standing,
  standing,
  standingRow,
} from "./providersPage.logic";
import { DetailBody, DetailHeader, DetailSection, SplitBack, SplitCard, SplitList, SplitListItem } from "./SplitCard";
import { useSplitDetail } from "./useSplitScroll";

/** What the Providers section reads, so a change elsewhere doesn't re-render it. */
export type ProvidersSettings = Pick<AppSettings, "providers" | "handoffMenus" | "t3LinkTarget" | "agentT3Threads">;

/** Picks ProvidersSettings for useSettingsSelect. */
export const selectProvidersSettings = ({
  providers,
  handoffMenus,
  t3LinkTarget,
  agentT3Threads,
}: AppSettings): ProvidersSettings => ({ providers, handoffMenus, t3LinkTarget, agentT3Threads });

export function ProvidersSection({ settings }: { settings: ProvidersSettings }) {
  const update = useUpdateProviders();
  const fleet = useFleet();
  const reports = useMachineProviders(PARTS_ON_CONNECT).data?.machines;
  const access = useBoardAccess().data;
  const machines = orderFleet(fleet.data?.machines ?? [], useThisComputerInstanceId());

  // The provider the user picked; a link to one, or to one of its rows, picks it (as Models picks a tier).
  const [{ asked, atItem }] = useState(() => {
    const search = new URLSearchParams(window.location.search).get("provider");
    const hash = decodeURIComponent(window.location.hash.slice(1));
    return {
      asked: providerOfTarget(hash) ?? providerOfTarget(`agents.providers.${search}`),
      atItem: isProviderItem(hash),
    };
  });
  const [picked, setPicked] = useState<ProviderId>(() => firstProvider(asked, settings.providers));
  // A link to the provider itself is to its switch, which is in the list.
  const split = useSplitDetail(asked !== null && PROVIDERS[asked].offered && !atItem);
  // Kept from one provider to the next: a machine looked for is often looked for on each.
  const [search, setSearch] = useState(NO_ROW_SEARCH);
  const target = useSettingsNav((s) => s.scrollTarget);
  const [followed, setFollowed] = useState<number | null>(null);
  if (target && target.nonce !== followed) {
    setFollowed(target.nonce);
    const id = providerOfTarget(target.id);
    const offered = id !== null && PROVIDERS[id].offered;
    if (offered) setPicked(id);
    split.follow(offered && !isProviderItem(target.id));
    // The row it leads to may be of a machine the search leaves out.
    if (isProviderMachineRow(target.id)) setSearch(NO_ROW_SEARCH);
  }

  const on = (id: ProviderId) => settings.providers.some((p) => p.id === id && p.enabled);
  const standings = (id: ProviderId) =>
    machines.map((m) =>
      standing(
        id,
        m,
        reports?.find((r) => r.machine.id === m.id),
        access?.find((a) => a.machineId === m.id),
      ),
    );
  return (
    <section id="agents.providers" className="scroll-mt-4 space-y-2.5">
      <CardHeading
        title="Providers"
        headerAction={
          <EditingControls>
            <RescanButton machineIds={machines.filter((m) => m.connection === "connected").map((m) => m.id)} />
          </EditingControls>
        }
      />
      <SplitCard
        detailOpen={split.opened}
        list={
          <div ref={split.list}>
            <SplitList label="Providers">
              {OFFERED_PROVIDERS.map((id) => {
                const list = standings(id);
                const line = listLine(list);
                return (
                  <SplitListItem
                    key={id}
                    id={`agents.providers.${id}`}
                    icon={<ProviderIcon id={id} />}
                    title={PROVIDERS[id].label}
                    badge={on(id) ? <StatusDot tone={line.tone} label={line.text} /> : undefined}
                    subtitle={on(id) ? line.text : offLine(list)}
                    dimmed={!on(id)}
                    selected={picked === id}
                    onSelect={() => {
                      setPicked(id);
                      split.open();
                    }}
                    trailing={
                      <EditingControls>
                        <Switch
                          size="sm"
                          aria-label={`${PROVIDERS[id].label} on`}
                          checked={on(id)}
                          onCheckedChange={(enabled) => {
                            setPicked(id);
                            // Cortex then connects it to the board on each machine that has it, or takes that out again.
                            update.mutate((current) => patchProvider(withProvider(current, id), id, { enabled }));
                          }}
                        />
                      </EditingControls>
                    }
                  />
                );
              })}
            </SplitList>
          </div>
        }
      >
        <ProviderDetail
          key={picked}
          id={picked}
          on={on(picked)}
          list={standings(picked)}
          loading={fleet.isPending ? "Asking the machines…" : (fleet.error?.message ?? null)}
          needsUpdate={(machineId) => access?.find((a) => a.machineId === machineId)?.needsUpdate ?? false}
          settings={settings}
          search={search}
          onSearch={setSearch}
          onBack={split.back}
        />
      </SplitCard>
    </section>
  );
}

/** Asks every connected machine again what it has, and whether it is signed in. */
function RescanButton({ machineIds }: { machineIds: string[] }) {
  const rescan = useRescanMachineProviders();
  const check = useCheckMachineReadiness();
  const busy = rescan.isPending || check.isPending;
  return (
    <Button
      size="xs"
      variant="ghost-muted"
      className="-me-2"
      disabled={busy || machineIds.length === 0}
      aria-busy={busy}
      title={machineIds.length === 0 ? "No machine is connected" : "Ask every connected machine again"}
      onClick={() => {
        rescan.mutate({});
        for (const id of machineIds) check.mutate(id);
      }}
    >
      <RefreshCwIcon className={cn(busy && "motion-safe:visible-animate-spin")} />
      {busy ? "Rescanning…" : "Rescan"}
    </Button>
  );
}

function ProviderDetail({
  id,
  on,
  list,
  loading,
  needsUpdate,
  settings,
  search,
  onSearch,
  onBack,
}: {
  id: ProviderId;
  on: boolean;
  list: Standing[];
  /** What to say in place of the machines while they aren't known; null once they are. */
  loading: string | null;
  needsUpdate: (machineId: string) => boolean;
  settings: ProvidersSettings;
  /** For the machines, once they are many. */
  search: RowSearch;
  onSearch: (search: RowSearch) => void;
  onBack: () => void;
}) {
  const only = list.length === 1 ? list[0]! : null;
  const syncs = useSkillSync().data;
  const rows = list.map((s) =>
    standingRow(
      s,
      on
        ? boardSkills(
            id,
            s,
            syncs?.find((sync) => sync.machineId === s.machine.id),
          )
        : null,
    ),
  );
  const t3 = id === "t3-code";
  const notes = providerNotes(id);
  return (
    <DetailBody>
      <SplitBack label="Providers" onBack={onBack} />
      <DetailHeader
        icon={<ProviderIcon id={id} className="size-6" />}
        title={PROVIDERS[id].label}
        subtitle={
          !on ? "Switched off: nothing runs on it." : list.length === 0 ? null : <StatusText line={headingLine(list)} />
        }
      />
      <DetailSection
        title={list.length > 1 ? "Machines" : "Connection"}
        info={
          t3
            ? "T3 Code runs on each machine, and is paired once with a link it makes."
            : "Each machine runs the command from its own PATH, unless you give it another path here."
        }
      >
        {list.length === 0 ? (
          <SettingsNote>
            {loading ?? (
              <>
                No machine yet: add one under <SettingsLink to="cortex">Cortex</SettingsLink>.
              </>
            )}
          </SettingsNote>
        ) : null}
        <MachineRowsTools rows={rows} search={search} onSearch={onSearch} />
        {/* Around the rows alone: searching them works on a board that takes no edits. */}
        <EditingControls className="[&>*+*]:border-t [&>*+*]:border-border/50 [&>[data-slot=settings-row]]:rounded-none">
          <MachineRows all={rows} rows={rows} search={search}>
            {({ standing: s }) =>
              t3 ? (
                <T3Row key={s.machine.id} standing={s} only={only !== null} primary={s === list[0]} />
              ) : (
                // A link to the provider's command (`agents.providers.codex.cli-path`) opens the first machine's.
                <CliRow key={s.machine.id} id={id} standing={s} only={only !== null} primary={s === list[0]} />
              )
            }
          </MachineRows>
        </EditingControls>
        {on && notes.length > 0 ? (
          <SettingsNote>
            <span className="flex items-center gap-1">
              Not held to every limit.
              <InfoHover label="Which limits it isn't held to">{notes.join(" ")}</InfoHover>
            </span>
          </SettingsNote>
        ) : null}
      </DetailSection>
      <EditingControls>
        {on ? <BoardAccess id={id} rows={rows} needsUpdate={needsUpdate} search={search} /> : null}
        {on ? <InTheApp id={id} settings={settings} /> : null}
      </EditingControls>
    </DetailBody>
  );
}

/** How a provider stands on a machine, with what there is to know or do about it under it. */
const rowStatus = (s: Standing) => (
  <>
    <StatusText line={{ tone: s.tone, text: [s.line, s.version].filter(Boolean).join(" · ") }} />
    {s.note ? <span className="mt-1 block max-w-xl break-words">{s.note}</span> : null}
    {s.machine.connection === "needs-update" ? (
      <span className="mt-1 block">
        <SettingsLink to={machineAnchor(s.machine.id)}>Update {s.machine.name}</SettingsLink>
      </span>
    ) : null}
  </>
);

function CliRow({
  id,
  standing: s,
  only,
  primary,
}: {
  id: ProviderId;
  standing: Standing;
  only: boolean;
  primary: boolean;
}) {
  const setPath = useSetMachineCliPath();
  const { machine } = s;
  return (
    <SettingsRow
      id={cliPathRowId(id, machine.id, primary)}
      title={only ? "Command" : machine.name}
      status={rowStatus(s)}
      control={
        <BlurInput
          size="sm"
          className={SETTINGS_TEXT_WIDTH}
          aria-label={`${PROVIDERS[id].label} command on ${machine.name}`}
          placeholder={PROVIDERS[id].cli ?? ""}
          disabled={s.blocked !== null}
          title={s.blocked ?? undefined}
          value={s.cliPath}
          onSave={(next) => setPath.mutateAsync({ machineId: machine.id, provider: id, path: next.trim() || null })}
        />
      }
    >
      {s.signIn ? (
        <div className="mt-2 space-y-1">
          <p className="text-xs text-muted-foreground">Sign in on {machine.name}, then Rescan:</p>
          <CommandSnippet command={s.signIn} />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function T3Row({ standing: s, only, primary }: { standing: Standing; only: boolean; primary: boolean }) {
  const connect = useConnectMachineT3();
  const { machine } = s;
  const [asking, setAsking] = useState(false);
  const [link, setLink] = useState("");
  const [warning, setWarning] = useState<string | null>(null);
  const submit = () => {
    const value = link.trim();
    if (!value || connect.isPending) return;
    setWarning(null);
    connect.mutate(
      { id: machine.id, value },
      {
        // The link is single use: it is cleared whether or not it worked.
        onSettled: () => setLink(""),
        onSuccess: (result) => {
          setWarning(result.warning);
          setAsking(false);
        },
      },
    );
  };
  const said = connect.error?.message ?? warning;
  return (
    <SettingsRow
      // Where links and search lead, as to a CLI's command.
      {...(primary ? { id: "agents.providers.t3-code.connection" } : {})}
      title={only ? "T3 Code app" : machine.name}
      info={<PairingHelp name={machine.name} />}
      infoLabel="How to get a pairing link"
      status={rowStatus(s)}
      control={
        s.blocked !== null ? undefined : asking || !s.ready ? (
          <>
            <Input
              size="sm"
              type="password"
              spellCheck={false}
              autoComplete="off"
              className={SETTINGS_TEXT_WIDTH}
              placeholder="Pairing link"
              aria-label={`Pairing link for ${machine.name}`}
              value={link}
              onChange={(e) => setLink(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
            <Button size="sm" variant="outline" disabled={!link.trim() || connect.isPending} onClick={submit}>
              {connect.isPending ? "Connecting…" : "Connect"}
            </Button>
          </>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setAsking(true)}>
            Reconnect
          </Button>
        )
      }
    >
      {said ? (
        <p
          role="status"
          className={cn("mt-2 max-w-xl text-xs break-words", connect.error ? "text-destructive" : "text-warning")}
        >
          {asSentence(said)}
        </p>
      ) : null}
    </SettingsRow>
  );
}

const LINK_TARGETS = [
  { value: "desktop", label: "Desktop app" },
  { value: "browser", label: "Browser" },
] as const;

/** Where the app offers the provider, the same on every machine. */
function InTheApp({ id, settings }: { id: ProviderId; settings: ProvidersSettings }) {
  const save = useUpdateSettings();
  return (
    <DetailSection title="In the app">
      <SettingsRow
        id={`agents.providers.${id}.handoff-menus`}
        title="Show in hand-off menus"
        control={
          <Switch
            aria-label={`Show ${PROVIDERS[id].label} in hand-off menus`}
            checked={settings.handoffMenus[id]}
            onCheckedChange={(checked) => save.mutate({ handoffMenus: { [id]: checked } })}
          />
        }
      />
      {id === "t3-code" ? (
        <>
          <SettingsRow
            id="agents.providers.t3-code.open-links-in"
            title="Open thread links in"
            control={
              <Select
                items={LINK_TARGETS}
                value={settings.t3LinkTarget}
                onValueChange={(value) => {
                  if (value === "desktop" || value === "browser") save.mutate({ t3LinkTarget: value });
                }}
              >
                <SelectTrigger size="sm" className="sm:w-40" aria-label="Open thread links in">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  {LINK_TARGETS.map((target) => (
                    <SelectItem key={target.value} value={target.value}>
                      {target.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
          <SettingsRow
            id="agents.providers.t3-code.agent-threads"
            title="Let agents start threads"
            description="An agent running an epic can start its tasks in new threads."
            info="Each thread gets a new worktree, the task's suggested model or T3 Code's default, and no more access than T3 Code's default. The agent may also message them in your name. Off: it uses subagents or gives you prompts to paste."
            control={
              <Switch
                aria-label="Let agents start threads"
                checked={settings.agentT3Threads}
                onCheckedChange={(agentT3Threads) => save.mutate({ agentT3Threads })}
              />
            }
          />
        </>
      ) : null}
    </DetailSection>
  );
}

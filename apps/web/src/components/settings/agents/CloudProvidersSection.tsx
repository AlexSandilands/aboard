import { OFFERED_PROVIDERS, PROVIDERS, type AppSettings, type HandoffTarget, type ProviderId } from "@repo/contracts";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { useUpdateProviders, useUpdateSettings } from "~/state/mutations";
import { patchProvider, providerRow, withProvider } from "../providers.logic";
import { SettingsNote, SettingsRow, SettingsSection, SettingsSubsection } from "../shell/settingsLayout";
import { MachineProvidersSection } from "./MachineProvidersSection";
import { ProviderIcon } from "./ProviderIcon";

/** What the Providers section reads: its switches, so a change elsewhere doesn't re-render it. */
export type ProvidersSettings = Pick<AppSettings, "providers" | "handoffMenus" | "t3LinkTarget" | "agentT3Threads">;

/** Picks ProvidersSettings for useSettingsSelect. */
export const selectProvidersSettings = ({
  providers,
  handoffMenus,
  t3LinkTarget,
  agentT3Threads,
}: AppSettings): ProvidersSettings => ({ providers, handoffMenus, t3LinkTarget, agentT3Threads });

/**
 * Providers: which ones the board's machines use for its tasks and how the board offers them, then what each machine
 * has of them. Switching one on and where it shows are the board's; each CLI, its path and its login are the
 * machine's own, so they are set on the machine's card below.
 */
export function CloudProvidersSection({ settings }: { settings: ProvidersSettings }) {
  const update = useUpdateProviders();
  const { providers } = settings;
  const setEnabled = (id: ProviderId, enabled: boolean) =>
    update.mutate((current) => patchProvider(withProvider(current, id), id, { enabled }));
  const none = !providers.some((p) => p.enabled);
  const on = (id: ProviderId) => providers.some((p) => p.id === id && p.enabled);
  return (
    <SettingsSubsection id="agents.providers">
      <SettingsSection title="Providers">
        {none ? <SettingsNote>Switch one on: until then Sail starts no task.</SettingsNote> : null}
        {OFFERED_PROVIDERS.map((id) => {
          const row = providerRow(id, on(id));
          return (
            <SettingsRow
              key={id}
              id={`agents.providers.${id}`}
              title={
                <span className="flex items-center gap-2">
                  <ProviderIcon id={id} />
                  {PROVIDERS[id].label}
                </span>
              }
              info={row.info}
              {...(row.status ? { status: row.status } : {})}
              control={
                <Switch
                  aria-label={`${PROVIDERS[id].label} on`}
                  checked={on(id)}
                  onCheckedChange={(enabled) => setEnabled(id, enabled)}
                />
              }
            />
          );
        })}
      </SettingsSection>
      {none ? null : (
        <div className="mt-6 space-y-6">
          <MenusAndLinks settings={settings} on={on} />
          <MachineProvidersSection providers={providers} />
        </div>
      )}
    </SettingsSubsection>
  );
}

const LINK_TARGETS = [
  { value: "desktop", label: "Desktop app" },
  { value: "browser", label: "Browser" },
] as const;

/** How the board offers the providers switched on, the same on every machine. */
function MenusAndLinks({ settings, on }: { settings: ProvidersSettings; on: (id: ProviderId) => boolean }) {
  const updateSettings = useUpdateSettings();
  const shown = OFFERED_PROVIDERS.filter(on);
  return (
    <SettingsSection title="Menus and links">
      {shown.map((id) => (
        <HandoffMenuRow key={id} target={id} settings={settings} />
      ))}
      {on("t3-code") ? (
        <>
          <SettingsRow
            id="agents.providers.t3-code.open-links-in"
            title="Open thread links in"
            info="Where “Open in T3 Code” goes. The other target stays in the link's menu."
            control={
              <Select
                items={LINK_TARGETS}
                value={settings.t3LinkTarget}
                onValueChange={(value) => {
                  if (value === "desktop" || value === "browser") updateSettings.mutate({ t3LinkTarget: value });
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
            info="An agent orchestrating an epic may start its tasks in new T3 threads. Each thread gets a new worktree, the task's suggested model or T3's default, and no more access than T3's default. The agent may also message them in your name. Off: it uses subagents or gives you prompts to paste."
            control={
              <Switch
                aria-label="Let agents start threads"
                checked={settings.agentT3Threads}
                onCheckedChange={(checked) => updateSettings.mutate({ agentT3Threads: checked })}
              />
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}

/** "New Claude Code session…" and the like in the board's menus. */
function HandoffMenuRow({ target, settings }: { target: HandoffTarget; settings: ProvidersSettings }) {
  const updateSettings = useUpdateSettings();
  const { label } = PROVIDERS[target];
  const what = target === "t3-code" ? "New T3 Code thread" : `New ${label} session`;
  return (
    <SettingsRow
      id={`agents.providers.${target}.handoff-menus`}
      title={`Show ${label} in hand-off menus`}
      info={`Offers “${what}…” on tasks and lanes when it can start. Off hides it from the hand-off, Plan tasks, Suggest epics and Fix PR menus. Linked sessions and threads still open.`}
      control={
        <Switch
          aria-label={`Show ${what} in hand-off menus`}
          checked={settings.handoffMenus[target]}
          onCheckedChange={(checked) => updateSettings.mutate({ handoffMenus: { [target]: checked } })}
        />
      }
    />
  );
}

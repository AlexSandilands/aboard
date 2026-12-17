import {
  AgentHarness,
  BRAND,
  OFFERED_PROVIDERS,
  PROVIDERS,
  type AppSettings,
  type HandoffTarget,
  type ProviderId,
} from "@repo/contracts";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { useUpdateProviders, useUpdateSettings } from "~/state/mutations";
import { useUserMcpServers } from "~/state/queries";
import { mcpProviderItems, mcpProviderState, patchProvider, providerNotes, withProvider } from "../providers.logic";
import {
  SETTINGS_PICKER_WIDTH,
  SettingsNote,
  SettingsRow,
  SettingsSection,
  SettingsSubsection,
  StatusDot,
} from "../settingsLayout";
import { MachineProvidersSection } from "./MachineProvidersSection";
import { ProviderIcon } from "./ProviderIcon";

/** What the Providers section reads: its switches, so a change elsewhere doesn't re-render it. */
export type ProvidersSettings = Pick<
  AppSettings,
  "providers" | "handoffMenus" | "t3LinkTarget" | "agentT3Threads" | "mcpProvider"
>;

/** Picks ProvidersSettings for useSettingsSelect. */
export const selectProvidersSettings = ({
  providers,
  handoffMenus,
  t3LinkTarget,
  agentT3Threads,
  mcpProvider,
}: AppSettings): ProvidersSettings => ({
  providers,
  handoffMenus,
  t3LinkTarget,
  agentT3Threads,
  mcpProvider,
});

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
        <SettingsNote>
          {none
            ? "Switch on the agents your machines should use. Until then Sail starts no task. "
            : "The agents your machines use for this board's tasks. "}
          Each is installed and signed in on the machine: its card below says what it has.
        </SettingsNote>
        {OFFERED_PROVIDERS.map((id) => {
          // What it can't be held to matters once it is in use.
          const notes = on(id) ? providerNotes(id) : [];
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
              description={PROVIDERS[id].blurb}
              {...(notes.length > 0 ? { status: notes.join(" ") } : {})}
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

/** "Follows the only provider switched on": the select's value for no board-wide choice. */
const UNSET = "unset";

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
            description="Where “Open in T3 Code” goes."
            info="The other target stays in the link's menu."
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
            description="Let an agent orchestrating an epic start its tasks in new T3 threads."
            info="Each thread gets a new worktree, the task's suggested model or T3's default, and no more access than T3's default. The agent may also message them in your name. Off: it uses subagents or gives you prompts to paste."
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
      <OwnMcpServers settings={settings} />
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
      description={`Offer “${what}…” on tasks and lanes when it can start.`}
      info="Off hides it from the hand-off, Plan tasks, Suggest epics and Fix PR menus. Linked sessions and threads still open."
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

/**
 * The board-wide provider for the user's own MCP servers (ADR 0022): which CLI's servers ticket imports and
 * automations with such tools run through. The board never installs one; it shows what that CLI lists on the machines.
 */
function OwnMcpServers({ settings }: { settings: ProvidersSettings }) {
  const updateSettings = useUpdateSettings();
  const items = mcpProviderItems(settings);
  const state = mcpProviderState(settings);
  const listed = useUserMcpServers(state.tone === "success" ? state.provider : null).data?.servers;
  const options = [{ value: UNSET, label: "Not chosen" }, ...items];
  // A stored choice that isn't switched on still shows, so the warning names what is chosen.
  if (settings.mcpProvider && !items.some((item) => item.value === settings.mcpProvider)) {
    options.push({
      value: settings.mcpProvider,
      label: `${PROVIDERS[settings.mcpProvider].label} (off)`,
    });
  }
  return (
    <SettingsRow
      id="agents.providers.own-mcp"
      title="Your own MCP servers"
      description="Ticket imports, and automations whose tools name an MCP server, run on this provider with the servers you set up in its CLI. A ticket system or an automation can choose another."
      info={`${BRAND.name} never installs, copies or writes an MCP server: set it up yourself, in the one CLI you want it in on each machine, so it doesn't add to the others' context. Not chosen follows the only provider switched on.`}
      status={
        <span className="flex items-start gap-1.5">
          <StatusDot
            tone={state.tone}
            label={state.tone === "success" ? "Chosen" : "Needs a choice"}
            className="mt-1"
          />
          <span>
            {state.detail}
            {listed && state.provider
              ? ` Its MCP servers on your machines: ${listed.length > 0 ? listed.join(", ") : "none yet"}.`
              : ""}
          </span>
        </span>
      }
      control={
        <Select
          items={options}
          value={settings.mcpProvider ?? UNSET}
          onValueChange={(value) => {
            const parsed = AgentHarness.safeParse(value);
            updateSettings.mutate({
              mcpProvider: parsed.success ? parsed.data : null,
            });
          }}
        >
          <SelectTrigger size="sm" className={SETTINGS_PICKER_WIDTH} aria-label="Provider for your own MCP servers">
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

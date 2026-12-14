import { OFFERED_PROVIDERS, PROVIDERS, type AppSettings, type ProviderId } from "@repo/contracts";
import { Switch } from "~/components/ui/switch";
import { useUpdateProviders } from "~/state/mutations";
import { patchProvider, providerNotes, withProvider } from "../providers.logic";
import { SettingsNote, SettingsRow, SettingsSection, SettingsSubsection } from "../settingsLayout";
import { ProviderIcon } from "./ProviderIcon";

/**
 * Providers on a board in the cloud: which ones its machines use for its tasks. The CLIs, their paths and their logins
 * are each machine's own (Integrations › Fleet), so there is nothing else to set here.
 */
export function CloudProvidersSection({ providers }: { providers: AppSettings["providers"] }) {
  const update = useUpdateProviders();
  const setEnabled = (id: ProviderId, enabled: boolean) =>
    update.mutate((current) => patchProvider(withProvider(current, id), id, { enabled }));
  const none = !providers.some((p) => p.enabled);
  return (
    <SettingsSubsection id="agents.providers">
      <SettingsSection title="Providers">
        <SettingsNote>
          {none
            ? "Switch on the agents your machines should use. Until then Sail starts no task. "
            : "The agents your machines use for this board's tasks. "}
          Each is installed and signed in on the machine: its card under Integrations › Fleet says which are ready.
        </SettingsNote>
        {OFFERED_PROVIDERS.map((id) => {
          const on = providers.some((p) => p.id === id && p.enabled);
          // What it can't be held to matters once it is in use.
          const notes = on ? providerNotes(id) : [];
          return (
            <SettingsRow
              key={id}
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
                  checked={on}
                  onCheckedChange={(enabled) => setEnabled(id, enabled)}
                />
              }
            />
          );
        })}
      </SettingsSection>
    </SettingsSubsection>
  );
}

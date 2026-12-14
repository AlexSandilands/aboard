import { activeProviderIds, type AppSettings, type T3IntegrationStatus } from "@repo/contracts";
import { memo } from "react";
import { useInCloud, useIntegrationsStatus, useSettingsSelect } from "~/state/queries";
import { NeedsRunnerSection } from "../NeedsRunnerSection";
import { SettingsSubsection } from "../settingsLayout";
import { selectProviderEditorSettings } from "../ProviderEditors";
import { CustomHandoffsSection, selectHandoffsSettings } from "./CustomHandoffsSection";
import { ModelsSection, selectModelsSettings } from "./ModelsSection";
import { OperationsSection } from "./OperationsSection";
import { ProvidersSection } from "./ProvidersSection";
import { shownProviders } from "../providers.logic";

/**
 * Settings → Agents: split cards of the same shape (Providers, Models, Custom hand-offs), then the Operations rows. Everything that
 * comes in numbers (providers, tiers, custom models) is a row in a list with the selected one's settings beside it, so
 * the page is the same shape with one provider or eight. Before a provider is added there is one empty state and
 * nothing else. A board in the cloud has a note for Providers, and the custom hand-offs its machines start.
 */
export function AgentsPage({ settings }: { settings: AppSettings }) {
  const t3 = useIntegrationsStatus().data?.t3;
  const inCloud = useInCloud();
  const any = shownProviders(settings.providers).length > 0;
  return (
    <>
      {inCloud ? (
        <SettingsSubsection id="agents.providers">
          <NeedsRunnerSection title="Providers">
            Needs a runner. A board in the cloud runs no agent apps of its own: each connected machine uses the ones
            installed there. Its card under Integrations › Fleet says which are ready.
          </NeedsRunnerSection>
        </SettingsSubsection>
      ) : (
        <Providers />
      )}
      {any ? <Models t3={t3} /> : null}
      {any || inCloud ? <Handoffs /> : null}
      {any ? <OperationsSection blocked={activeProviderIds(settings).length === 0} /> : null}
    </>
  );
}

// Each section reads only its own settings, so a pick in one doesn't re-render the others (the page re-renders on
// every change).
const Providers = memo(function Providers() {
  const settings = useSettingsSelect(selectProviderEditorSettings);
  return settings ? <ProvidersSection settings={settings} /> : null;
});

const Models = memo(function Models({ t3 }: { t3: T3IntegrationStatus | undefined }) {
  const settings = useSettingsSelect(selectModelsSettings);
  return settings ? <ModelsSection settings={settings} t3={t3} /> : null;
});

const Handoffs = memo(function Handoffs() {
  const settings = useSettingsSelect(selectHandoffsSettings);
  return settings ? <CustomHandoffsSection settings={settings} /> : null;
});

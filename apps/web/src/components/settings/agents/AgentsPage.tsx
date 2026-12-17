import { activeProviderIds, type AppSettings, type T3IntegrationStatus } from "@repo/contracts";
import { memo } from "react";
import { useIntegrationsStatus, useSettingsSelect } from "~/state/queries";
import { CloudProvidersSection, selectProvidersSettings } from "./CloudProvidersSection";
import { CustomHandoffsSection, selectHandoffsSettings } from "./CustomHandoffsSection";
import { ModelsSection, selectModelsSettings } from "./ModelsSection";
import { OperationsSection } from "./OperationsSection";
import { SkillsSection } from "./SkillsSection";
import { shownProviders } from "../providers.logic";

/**
 * Settings → Agents: split cards of the same shape (Providers, Models, Custom hand-offs, Skills), then the Operations rows. Everything that
 * comes in numbers (providers, tiers, custom models) is a row in a list with the selected one's settings beside it, so
 * the page is the same shape with one provider or eight. Before a provider is added there is one empty state and
 * nothing else. Providers is a switch per provider, then a card per machine with what it has of them, and the custom
 * hand-offs they start show from the first.
 */
export function AgentsPage({ settings }: { settings: AppSettings }) {
  const t3 = useIntegrationsStatus().data?.t3;
  const any = shownProviders(settings.providers).length > 0;
  return (
    <>
      <CloudProviders />
      {any ? <Models t3={t3} /> : null}
      <Handoffs />
      {any ? <SkillsSection /> : null}
      {any ? <OperationsSection blocked={activeProviderIds(settings).length === 0} /> : null}
    </>
  );
}

// Each section reads only its own settings, so a pick in one doesn't re-render the others (the page re-renders on
// every change).
const CloudProviders = memo(function CloudProviders() {
  const settings = useSettingsSelect(selectProvidersSettings);
  return settings ? <CloudProvidersSection settings={settings} /> : null;
});

const Models = memo(function Models({ t3 }: { t3: T3IntegrationStatus | undefined }) {
  const settings = useSettingsSelect(selectModelsSettings);
  return settings ? <ModelsSection settings={settings} t3={t3} /> : null;
});

const Handoffs = memo(function Handoffs() {
  const settings = useSettingsSelect(selectHandoffsSettings);
  return settings ? <CustomHandoffsSection settings={settings} /> : null;
});

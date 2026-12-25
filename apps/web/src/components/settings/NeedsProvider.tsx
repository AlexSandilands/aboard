import { SettingsLink } from "./shell/settingsLayout";

/** Nothing on can run it: what a provider has to do for it (`ModelRefusal.providerFor`), and where one is added. */
export const NeedsProvider = ({ providerFor }: { providerFor: string }) => (
  <span>
    Needs a provider{providerFor}: <SettingsLink to="agents.providers">Providers</SettingsLink>
  </span>
);

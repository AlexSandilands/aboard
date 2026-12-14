import type { ReactNode } from "react";
import { SettingsNote, SettingsSection } from "./settingsLayout";

/** Stands where a section would be that sets up something on the user's computer, on a board served from the cloud. */
export function NeedsRunnerSection({ id, title, children }: { id?: string; title: string; children: ReactNode }) {
  return (
    <SettingsSection {...(id ? { id } : {})} title={title}>
      <SettingsNote>{children}</SettingsNote>
    </SettingsSection>
  );
}

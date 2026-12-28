// Everything the settings routes render, loaded as one script when Settings first opens (router.tsx).
export { OpenRunsWindow } from "~/components/sail/OpenRunsWindow";
export { CardEditorPage } from "./card/CardEditorPage";
export {
  AutomationRequestPage,
  CustomAutomationEditorPage,
  CustomAutomationImportPage,
  RuleEditorPage,
} from "./pages/EditorPages";
export { SettingsPage } from "./pages/SettingsPage";
export { SettingsShell } from "./shell/SettingsShell";

import { createRoot } from "react-dom/client";
import { ToastProvider } from "~/components/ui/toast";
import { TooltipProvider } from "~/components/ui/tooltip";
import { initTheme } from "~/hooks/useTheme";
import { initAppearance } from "~/theme/appearance";
import { Bar } from "./Bar";
import { Board } from "./Board";
import { GuideWindow } from "./GuideWindow";
import { Settings } from "./Settings";
import { useMock } from "./state";
import "./mockup.css";

initTheme();
initAppearance();

function Mockup() {
  const { settings, guide } = useMock();
  return (
    <div className="flex h-dvh flex-col">
      <Bar />
      {/* What the app would be: everything in it is placed within this box. */}
      <div className="relative min-h-0 flex-1 overflow-hidden bg-background text-foreground">
        <Board />
        {settings ? <Settings page={settings} /> : null}
        {guide ? <GuideWindow at={guide.at} /> : null}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <ToastProvider>
      <Mockup />
    </ToastProvider>
  </TooltipProvider>,
);

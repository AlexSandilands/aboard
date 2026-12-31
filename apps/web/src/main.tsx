import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ToastProvider } from "./components/ui/toast.tsx";
import { TooltipProvider } from "./components/ui/tooltip.tsx";
import { initTheme } from "./hooks/useTheme.ts";
import { captureTokenFromHash } from "./lib/api.ts";
import { desktopBridge } from "./lib/desktopBridge.ts";
import { onBoard, tellDesktopBoard } from "./lib/boardAddress.ts";
import { preloadWhenIdle } from "./lib/idlePreload.ts";
import { trackLastInput } from "./lib/lastInput.ts";
import { registerServiceWorker } from "./lib/serviceWorker.ts";
import { syncDocumentWindowControlsOverlayClass } from "./lib/windowControlsOverlay.ts";
import { restoredProjectScope } from "./components/board/projectScope.logic.ts";
import { restoreBoardScope } from "./components/board/projectScopeRestore.ts";
import { router } from "./router.tsx";
import { queryDefaults } from "./state/queryDefaults.ts";
import { useProjectScope, useSettingsNav } from "./state/ui.ts";
import { refetchOnFocus } from "./state/windowFocus.ts";
import { initAppearance } from "./theme/appearance.ts";
import "./index.css";

tellDesktopBoard();
captureTokenFromHash();
syncDocumentWindowControlsOverlayClass();
trackLastInput();
initTheme();
initAppearance();
answerCommandLine();
refetchOnFocus(window);

restoreProjectScope();

/**
 * The desktop shell always loads the bare board URL, so a restart would drop the project scope. Before the first
 * render, a bare board takes the scope remembered last time; after that the URL rules (`useRememberProjectScope`, which
 * also restores a board first reached from another page). The board behind a window takes it too.
 */
function restoreProjectScope() {
  const { pathname, search } = router.state.location;
  if (pathname !== "/") {
    // Started in a window (a reload or a link into Settings or Stats): the board behind it has no URL of its own,
    // so it shows the remembered scope, and closing the window goes to the board with it.
    const remembered = restoredProjectScope("/", {}, useProjectScope.getState().projectIds);
    if (remembered) useSettingsNav.getState().setBoardReturn({ project: remembered });
    return;
  }
  const project = restoreBoardScope(pathname, search);
  if (!project) return;
  const params = new URLSearchParams(window.location.search);
  params.set("project", project);
  router.history.replace(`${onBoard(pathname)}?${params}${window.location.hash}`);
}

/** In the desktop app only, whose command line can change how it looks: a script of its own, which no browser loads. */
function answerCommandLine() {
  const bridge = desktopBridge();
  if (bridge?.onAppearanceAsk) {
    void import("./components/desktop/appearanceAsk.ts").then((m) => m.answerAppearanceAsks(bridge, queryClient));
  }
}

const queryClient = new QueryClient({ defaultOptions: queryDefaults });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ToastProvider>
          <RouterProvider router={router} context={{ queryClient }} />
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>
  </StrictMode>,
);

preloadWhenIdle();
registerServiceWorker();

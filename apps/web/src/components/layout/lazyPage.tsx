import { type ComponentType, createElement, useState } from "react";
import { useLeaveWindow } from "~/components/settings/shell/settingsNavigation";
import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { loadable } from "~/lib/loadable.logic";
import { APP_WINDOW_HEADER_CLASS, AppRouteModal, AppRouteModalClose } from "./AppRouteModal";
import { LoadFailed } from "./LoadFailed";

interface FailedProps {
  retrying: boolean;
  onRetry: () => void;
}

/**
 * Route components from a script loaded when one is first opened, with `Failed` in their place while it can't be. Not
 * the router's `lazyRouteComponent`: that reloads the page when a script is missing, which drops unsaved text, and gives
 * no way to try again.
 */
export function lazyPages<Script>(load: () => Promise<Script>, Failed: ComponentType<FailedProps>) {
  const page = loadable(load);
  return (pick: (script: Script) => ComponentType) => {
    function LazyPage() {
      // The router waits for `preload` before it renders this, so with no script here, loading it failed.
      const [script, setScript] = useState(() => page.script);
      const [retrying, setRetrying] = useState(false);
      if (script) return createElement(pick(script));
      const retry = async () => {
        setRetrying(true);
        await page.load();
        setScript(() => page.script);
        setRetrying(false);
      };
      return <Failed retrying={retrying} onRetry={() => void retry()} />;
    }
    LazyPage.preload = page.load;
    return LazyPage;
  };
}

/**
 * The window of a route whose page isn't there: still loading after a second (the route's `pendingComponent`), or not
 * loaded at all. The board behind is inert by then, so it can be closed like the real one.
 */
export function windowWithoutPage(label: string) {
  return function WindowWithoutPage({ retrying, onRetry }: Partial<FailedProps>) {
    const leave = useLeaveWindow();
    return (
      <AppRouteModal label={label} onClosed={leave}>
        <header className={APP_WINDOW_HEADER_CLASS}>
          <h1 className="truncate text-sm font-medium">{label}</h1>
          <AppRouteModalClose className="ms-auto" />
        </header>
        {onRetry ? (
          <LoadFailed title={`Couldn't load ${label}`} retrying={retrying ?? false} onRetry={onRetry} />
        ) : (
          <div className="flex flex-1 items-center justify-center">
            <Spinner size="lg" tone="muted" />
          </div>
        )}
      </AppRouteModal>
    );
  };
}

/** The social feed's page while its script can't be loaded. */
export function SocialFeedFailed(props: FailedProps) {
  const toBoard = useLeaveWindow();
  return (
    <LoadFailed title="Couldn't load the social network" {...props}>
      <Button variant="ghost" size="sm" onClick={toBoard}>
        Back to the board
      </Button>
    </LoadFailed>
  );
}

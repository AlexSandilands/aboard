import { isWebUrl } from "~/components/task/links.logic";
import { desktopBridge } from "~/lib/desktopBridge";
import {
  t3BrowserThreadUrl,
  t3DesktopThreadUrl,
  type AppSettings,
  type T3IntegrationStatus,
  type T3ThreadRef,
} from "@repo/contracts";

export interface T3LinkTargets {
  primary: { href: string; label: string };
  secondary: { href: string; label: string } | null;
}

/**
 * Builds "Open in T3 Code" targets for a thread. The desktop deep link always works when the
 * T3 desktop app is installed; the browser link needs a known T3 origin (from discovery). A thread on a connected
 * machine has no browser link: the origin we know is the board's own T3, not the machine's (which is loopback there).
 */
export function t3LinkTargets(
  ref: T3ThreadRef,
  t3: T3IntegrationStatus,
  settings: Pick<AppSettings, "t3LinkTarget"> | undefined,
): T3LinkTargets {
  const desktop = { href: t3DesktopThreadUrl(ref), label: "Open in T3 Code desktop" };
  const browser =
    t3.origin && !ref.machine ? { href: t3BrowserThreadUrl(t3.origin, ref), label: "Open in browser" } : null;
  if (settings?.t3LinkTarget === "browser" && browser) return { primary: browser, secondary: desktop };
  return { primary: desktop, secondary: browser };
}

/**
 * Whether a link opens as a new window. A web URL does. An app deep link (t3code://) opens in place in a browser, where a
 * new tab would stay behind empty. The desktop app hands a new window to the system without opening one, while a link in
 * place starts a navigation of the page that the shell has to cancel, after which the page's zoom could jump.
 */
const opensNewWindow = (href: string) => isWebUrl(href) || desktopBridge() !== null;

/** The props of an anchor to a web URL or an app deep link; `openHref` is the same for a button. */
export const linkProps = (href: string) =>
  opensNewWindow(href) ? { href, target: "_blank", rel: "noreferrer" } : { href };

export function openHref(href: string) {
  if (opensNewWindow(href)) window.open(href, "_blank", "noreferrer");
  else window.location.assign(href);
}

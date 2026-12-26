import { BRAND, brandLine, escapeHtml, STANDALONE_PAGE_TOKENS_CSS } from "@repo/contracts";
import { CORTEX_LOOK_CSS, cortexAbove, cortexSky } from "@repo/contracts/cortex-look";
import type { Context } from "hono";

// The server's own small pages: sign-in, connecting an app, passkeys and a server move's confirmations, all shown where
// the web app isn't (docs/features/cortex.md#sign-in-and-devices). Their look, the Cortex map's, is SVG and CSS alone, so
// it needs nothing of their policy.

// `connect-src` is for the owner at the browser's console, where a device can be added without a web app. The
// pages run no script of their own.
const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

/** A small page of the server's own: the web app isn't there before sign-in. `actions` is HTML. */
export function page(
  c: Context,
  status: 200 | 400 | 403 | 409 | 429 | 502,
  title: string,
  text: string,
  actions = "",
  /**
   * Where its forms may lead beside this server: a browser checks the redirect after a post too. `only`: there and
   * nowhere else, this server included.
   */
  formTo: readonly string[] | { only: string } = [],
  /** A script of this server's to run, the passkey pages' only: a passkey can't be asked for without one. */
  script?: string,
): Response {
  c.header("cache-control", "no-store");
  const forms = "only" in formTo ? formTo.only : ["'self'", ...formTo].join(" ");
  let csp = PAGE_CSP.replace("form-action 'self'", `form-action ${forms}`);
  if (script) csp = csp.replace("default-src 'none';", "default-src 'none'; script-src 'self';");
  c.header("content-security-policy", csp);
  return c.html(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(`${title} · ${BRAND.name}`)}</title>${script ? `<script src="${escapeHtml(script)}" defer></script>` : ""}
<style>
${STANDALONE_PAGE_TOKENS_CSS}
${CORTEX_LOOK_CSS}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:15px/1.5 system-ui,sans-serif;color:var(--text)}
main{box-sizing:border-box;width:min(24rem,calc(100vw - 2rem));margin-block:1.5rem;padding:1.75rem;border-radius:.75rem;background:var(--surface);border:1px solid var(--border)}
h1{margin:0 0 .5rem;font-size:1.15rem}p{margin:0 0 1.25rem;color:var(--text-muted)}
form,a.button{display:block;margin:0 0 .5rem}
button,a.button{box-sizing:border-box;width:100%;padding:.55rem 1rem;border-radius:.5rem;border:1px solid var(--input);background:transparent;color:inherit;font:inherit;text-align:center;text-decoration:none;cursor:pointer}
.primary{background:var(--message-action)!important;color:var(--message-action-foreground)!important;border-color:transparent}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
ul{margin:0 0 1.25rem;padding-left:1.1rem;color:var(--text-muted)}li{margin:0 0 .35rem}
strong{color:var(--text);font-weight:600}.note{font-size:13px}.where{overflow-wrap:anywhere}
label{display:block;margin:0 0 .25rem;font-size:13px;color:var(--text-muted)}
input{box-sizing:border-box;width:100%;margin:0 0 .75rem;padding:.5rem .6rem;border-radius:.5rem;border:1px solid var(--input);background:transparent;color:inherit;font:inherit}
button:disabled{opacity:.5;cursor:default}.status{margin:.75rem 0 0}.status:empty{display:none}
.tag{display:inline-block;margin-left:.35rem;padding:0 .4rem;border-radius:.3rem;font-size:12px;background:var(--muted);color:var(--text-muted)}
main>:last-child{margin-bottom:0}
</style></head><body>${cortexSky()}<main>${cortexAbove()}${brandLine(BRAND.name)}<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>${actions}</main></body></html>`,
    status,
  );
}

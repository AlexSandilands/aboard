import {
  BRAND,
  GITHUB_APP_CONNECT_PATH,
  GITHUB_APP_PATH,
  type GithubAppOutcome,
  type GithubStatus,
  escapeHtml,
  setupGithubPage,
} from "@repo/contracts";
import type { Hono, MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { AppError } from "../../errors.ts";
import { publicOrigin } from "../../signInConfig.ts";
import { EXPIRED, GITHUB_APP_WEB } from "../../integrations/git/githubApp.ts";
import { messageOf } from "../../integrations/util.ts";
import { deviceOf } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { page } from "../pages.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import { handle, noContent, parseQuery } from "../respond.ts";

const Return = z.object({
  code: z.string().max(200).optional(),
  state: z.string().max(200).optional(),
});

/**
 * Connecting Cortex's GitHub App (ADR 0034, docs/features/cortex.md#github): the owner's alone, at a signed-in browser,
 * as devices are. `…/connect` is a page whose button posts the app's manifest to GitHub. GitHub sends the browser back to
 * `…/callback` with the code and the state, and after the app is installed to `…/installed`; both answer with a redirect
 * to the page it started from: Settings, or the setup guide (`?from=setup`). Only in the cortex role: a runner reaches GitHub with `gh`.
 */
export function registerGithubAppRoutes(app: Hono, { config, integrations, server }: AppContext): void {
  const githubApp = integrations.githubApp;
  if (config.role !== "cortex" || !githubApp || !config.signIn) return;
  const signIn = config.signIn;
  const origin = () => publicOrigin(signIn, config.port);
  // GitHub's return is to the server's address with no board in it, so Settings is the default board's. The connection
  // is every board's anyway.
  const settingsPage = (query = "") => `${origin()}/settings/source-control${query}#integrations.github`;
  /** Where the browser lands with what happened: the page that connecting started from. */
  const landing = (outcome: GithubAppOutcome) => {
    const back = githubApp.back(outcome === "installed");
    return back ? `${origin()}${back}&github=${outcome}` : settingsPage(`?github=${outcome}`);
  };

  // GitHub's two returns come first, before the routes a page of this server alone calls: the browser comes back from
  // GitHub, another site, so with `local` sign-in it is no page of this server's (R3). The owner's still: a signed-in
  // browser, or with `local` this computer. The callback does nothing without the one-time state that the connect page
  // set out with, and `installed` only sends the browser on.
  const returning: MiddlewareHandler = async (c, next) =>
    deviceOf(c)?.kind === "browser"
      ? next()
      : forbidden(c, "Only the owner can connect GitHub, signed in with a browser");
  app.get(`${GITHUB_APP_PATH}/callback`, returning, async (c) => {
    c.header("cache-control", "no-store");
    let query: z.infer<typeof Return>;
    try {
      query = parseQuery(c, Return);
    } catch {
      return c.redirect(landing("failed"));
    }
    if (!query.code || !query.state) return c.redirect(landing("failed"));
    try {
      const { installUrl } = await githubApp.finish(query.code, query.state);
      // Straight on to choosing its repositories: an app installed nowhere reaches nothing.
      return c.redirect(installUrl);
    } catch (error) {
      const expired =
        error instanceof AppError && (error.details as { reason?: string } | undefined)?.reason === EXPIRED.reason;
      console.warn(`[github-app] connecting failed: ${messageOf(error)}`);
      return c.redirect(landing(expired ? "expired" : "failed"));
    }
  });

  // GitHub's setup URL, after the app is installed or its repositories changed. Nothing to store: which repositories the
  // app reaches is asked of GitHub each time.
  app.get(`${GITHUB_APP_PATH}/installed`, returning, (c) => c.redirect(landing("installed")));

  app.use(GITHUB_APP_PATH, ownerOnlyTo("connect GitHub"));
  app.use(`${GITHUB_APP_PATH}/*`, ownerOnlyTo("connect GitHub"));

  app.get(
    GITHUB_APP_PATH,
    handle(async (c) => {
      c.header("cache-control", "no-store");
      // `gh` is read again rather than answered from the last check: the owner looks here right after signing it in.
      const [appStatus, gh] = await Promise.all([githubApp.status(), integrations.checkGh()]);
      return c.json({ app: appStatus, gh } satisfies GithubStatus);
    }),
  );

  // Each time it is opened is a new start, whose state takes the place of the one before: it is never kept (page sends
  // no-store), and lapses after ten minutes.
  app.get(GITHUB_APP_CONNECT_PATH, (c) => {
    const step = setupGithubPage({ from: c.req.query("from"), via: c.req.queries("via"), set: c.req.query("set") });
    const setup = step === null ? undefined : `${server?.pagePath() ?? ""}${step}`;
    const back = setup
      ? `<a class="button" href="${escapeHtml(`${origin()}${setup}`)}">Back to setup</a>`
      : `<a class="button" href="${escapeHtml(settingsPage())}">Back to Settings</a>`;
    const refused = server?.readOnly() ?? null;
    if (refused) return page(c, 409, "GitHub can't be connected here", refused, back);
    const { action, manifest } = githubApp.start(origin(), setup);
    return page(
      c,
      200,
      "Connect GitHub",
      "GitHub makes an app that is yours, for this server alone. You name it there, then choose the repositories it may use.",
      `<ul><li>${escapeHtml(BRAND.name)} reads pull requests, checks and issues with it, and reviews and merges as it.</li>` +
        `<li>Its key stays on this server.</li></ul>` +
        `<form method="post" action="${escapeHtml(action)}">` +
        `<input type="hidden" name="manifest" value="${escapeHtml(manifest)}">` +
        `<button class="primary">Continue to GitHub</button></form>${back}`,
      { only: GITHUB_APP_WEB },
    );
  });

  app.delete(
    GITHUB_APP_PATH,
    handle((c) => {
      githubApp.disconnect();
      return noContent(c);
    }),
  );
}

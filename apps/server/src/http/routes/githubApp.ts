import { GITHUB_APP_PATH, type GithubAppOutcome, type GithubAppStart, type GithubAppStatus } from "@repo/contracts";
import type { Hono, MiddlewareHandler } from "hono";
import { z } from "zod";
import type { AppContext } from "../../app.ts";
import { AppError } from "../../errors.ts";
import { publicOrigin } from "../../signInConfig.ts";
import { EXPIRED } from "../../integrations/githubApp.ts";
import { messageOf } from "../../integrations/util.ts";
import { deviceOf } from "../caller.ts";
import { forbidden } from "../guard.ts";
import { ownerOnlyTo } from "../publicGuard.ts";
import { handle, noContent, parseQuery } from "../respond.ts";

const Return = z.object({
  code: z.string().max(200).optional(),
  state: z.string().max(200).optional(),
});

/**
 * Connecting a cloud server's GitHub App (ADR 0034, docs/features/cortex.md#github): the owner's alone, at a signed-in
 * browser, as devices are. GitHub sends the browser back to `…/callback` with the code and the state, and after the app
 * is installed to `…/installed`; both answer with a redirect to Settings. Only in the cortex role: a board elsewhere
 * reaches GitHub with `gh`.
 */
export function registerGithubAppRoutes(app: Hono, { config, integrations, server }: AppContext): void {
  const githubApp = integrations.githubApp;
  if (config.role !== "cortex" || !githubApp || !config.signIn) return;
  const signIn = config.signIn;
  const origin = () => publicOrigin(signIn, config.port);
  // GitHub's return is to the server's address with no board in it, so Settings is the default board's. The connection
  // is every board's anyway.
  const settings = (outcome: GithubAppOutcome) =>
    `${origin()}/settings/integrations?github=${outcome}#integrations.github`;

  // GitHub's two returns come first, before the routes a page of this server alone calls: the browser comes back from
  // GitHub, another site, so with `local` sign-in it is no page of this server's (R3). The owner's still: a signed-in
  // browser, or with `local` this computer. The callback does nothing without the one-time state that `start`, a
  // page's, set out with, and `installed` only sends the browser to Settings.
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
      return c.redirect(settings("failed"));
    }
    if (!query.code || !query.state) return c.redirect(settings("failed"));
    try {
      const { installUrl } = await githubApp.finish(query.code, query.state);
      // Straight on to choosing its repositories: an app installed nowhere reaches nothing.
      return c.redirect(installUrl);
    } catch (error) {
      const expired =
        error instanceof AppError && (error.details as { reason?: string } | undefined)?.reason === EXPIRED.reason;
      console.warn(`[github-app] connecting failed: ${messageOf(error)}`);
      return c.redirect(settings(expired ? "expired" : "failed"));
    }
  });

  // GitHub's setup URL, after the app is installed or its repositories changed. Nothing to store: which repositories the
  // app reaches is asked of GitHub each time.
  app.get(`${GITHUB_APP_PATH}/installed`, returning, (c) => c.redirect(settings("installed")));

  app.use(GITHUB_APP_PATH, ownerOnlyTo("connect GitHub"));
  app.use(`${GITHUB_APP_PATH}/*`, ownerOnlyTo("connect GitHub"));

  app.get(
    GITHUB_APP_PATH,
    handle(async (c) => {
      c.header("cache-control", "no-store");
      return c.json((await githubApp.status()) satisfies GithubAppStatus);
    }),
  );

  app.post(
    `${GITHUB_APP_PATH}/start`,
    handle((c) => {
      const refused = server?.readOnly() ?? null;
      if (refused) throw new AppError("CONFLICT", refused);
      c.header("cache-control", "no-store");
      return c.json(githubApp.start(origin()) satisfies GithubAppStart);
    }),
  );

  app.delete(
    GITHUB_APP_PATH,
    handle((c) => {
      githubApp.disconnect();
      return noContent(c);
    }),
  );
}

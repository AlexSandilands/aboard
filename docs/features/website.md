# The public page

Board task: #598.

One static page at the product's own domain (`siteUrl` in the root `package.json`, now `aboardcortex.dev`): the icon,
the name, one line on what it is, the README's demo, and links to the latest release, the guides and GitHub.

It exists so that Claude shows the app's icon on a custom connector. Anthropic doesn't document where that icon comes
from. Users who looked into it report that Claude asks Google's favicon service for the icon of the address's main
domain (its last two parts, not the server's own subdomain) and ignores the `icons` an MCP server sends
([claude-ai-mcp#152](https://github.com/anthropics/claude-ai-mcp/issues/152),
[#838](https://github.com/anthropics/claude-ai-mcp/issues/838)). So this may stop working, and Google takes its own
time to pick an icon up.

## How it works

`pnpm site:build` (`node scripts/build-site.ts`) writes `site/dist/`, which git ignores:

| Output                                                  | From                                                              |
| ------------------------------------------------------- | ----------------------------------------------------------------- |
| `index.html`, `404.html`                                | the same files in `site/`, with their `{{placeholders}}` filled in |
| `favicon.svg`, `favicon.ico`, `icon-*.png`, Apple's icon | `apps/web/public/favicons/a-card.svg`, the app's main icon        |
| `demo.avif`, `still.webp`                               | the README's demo and `.github/assets/task-panel.webp`            |
| `robots.txt`                                            | `site/robots.txt`, which lets every crawler in                    |

The name, the line, the links and the page's own address come from the root `package.json`, so none of them is typed
into the page. The build fails on a placeholder it has no value for. Without a `404.html`, Cloudflare Pages would
answer every unknown address with the home page. The demo and the still share one alt text. The page runs no JavaScript and loads nothing from another host. It follows the system's light or dark colours, and shows
the still to whoever asks for reduced motion, as the demo can't be paused.

## Hosting

[Cloudflare Pages](https://developers.cloudflare.com/pages/), on the account that holds the domain, connected to this
repository. It builds and publishes on every push to `main`, with no secret in GitHub and no workflow file.

| Setting              | Value                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| Framework preset     | None                                                                                              |
| Production branch    | `main`                                                                                            |
| Build command        | `pnpm install --frozen-lockfile --ignore-scripts --filter '{.}' && node scripts/build-site.ts`    |
| Build output         | `site/dist`                                                                                       |
| Root directory       | the repository's root (left empty)                                                                |
| Variables            | `NODE_VERSION` = `24`, `PNPM_VERSION` = `11.10.0` (as `packageManager`), `SKIP_DEPENDENCY_INSTALL` = `1` |
| Preview deployments  | None, or every branch pushed gets a public copy                                                   |

`SKIP_DEPENDENCY_INSTALL` and `--filter '{.}'` keep the install to the root's own tools, so a change to an app's
dependencies can't break this build.

### Setting it up

1. In the Cloudflare dashboard, open **Workers & Pages** → **Create application**, and take the **Pages** link at the
   bottom (**Get started** or **Continue to Pages**) → **Import an existing Git repository**.
2. Choose **GitHub**, give Cloudflare this repository only, select it → **Begin setup**.
3. Enter the settings above (the variables under **Environment variables**) → **Save and Deploy**.
4. In the project: **Settings** → **Build** → **Branch control** → set the preview branch to **None**.
5. In the project: **Custom domains** → **Set up a custom domain** → enter the domain → **Continue**, and confirm the
   DNS record Cloudflare adds.

> [!IMPORTANT]
> Leave the zone's `alex` DNS record alone, and keep it **DNS only**: it points at the maintainer's own server.

Then look the icon up at `https://www.google.com/s2/favicons?domain=aboardcortex.dev&sz=64`. It may take days. Once
it answers with the icon, remove the connector in Claude and add it again.

## Decisions

- **A page in this repository, on Cloudflare Pages.** The domain is already at Cloudflare, and connecting it to the
  repository needs no token. A project set up in the dashboard also needs no config file, which would have to spell
  out the product's name.
- **Icons drawn at build time.** One source, and no image files to keep in step with it. It costs the build an
  install of the root's tools.
- **No `icons` in the MCP server's `serverInfo`.** Claude is reported to ignore them, and two users say they stopped
  their server from connecting ([claude-ai-mcp#474](https://github.com/anthropics/claude-ai-mcp/issues/474)).

## Code map

| File                         | What it does                              |
| ---------------------------- | ----------------------------------------- |
| `site/index.html`            | The page, as a template                   |
| `site/404.html`              | The page for any other address            |
| `site/robots.txt`            | Lets every crawler in                     |
| `scripts/build-site.ts`      | Fills the template and draws the icons    |
| `scripts/build-site.test.ts` | Builds it and checks every file it names  |

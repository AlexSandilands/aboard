# The installed web app

Board task: #589.

A browser can install the board's web app: an icon on the phone's home screen that opens it full screen, with no
browser bar. How a user does it is in [the hosting guide](../guide/hosting.md#on-your-phone). Notifications on the phone
are not part of it yet (#603).

## The files

`packages/contracts/src/webAppFiles.ts` names them all, for the build, the page and the server's guard.

| File                               | From                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------- |
| `/app.webmanifest`                 | `apps/web/installFiles.ts`, with the name from `BRAND` and the default theme's background |
| `/icons/icon-*.png`                | the app's icon, `apps/web/public/favicons/a-card.svg`, drawn by the build                 |
| `/icons/maskable-*.png`            | the same, filled to the edges with room around the "A", for Android to cut its shape from |
| `/icons/apple-touch-icon.png`      | the same, filled to the edges: iOS paints transparent corners black                       |
| `/service-worker.js`               | `apps/web/public/service-worker.js`                                                       |

- **One install for the server.** It starts at `/`, which leads to the default board, and its scope is `/`, so every board
  (`/b/<name>/`) and the sign-in pages stay inside the app. A sign-in at another site (WorkOS, OpenID Connect) leaves
  the scope, and coming back returns to the app.
- **No sign-in for these files.** A browser asks for a manifest without the page's cookie, and Android has the icons
  fetched from outside the phone. `publicGuard.ts` opens exactly `INSTALL_FILES`, to reads, at the server's own address: under a
  board's (`/b/<id>/app.webmanifest`) an answer would tell a stranger that the board exists.

## The service worker

It has no `fetch` handler and opens no cache. Pages, the API and the event stream go to the server as if it weren't there,
so a phone can't be left on an old version: `index.html` is revalidated on each load ([`webApp.ts`](../../apps/server/src/http/webApp.ts)),
and the page after an update is the new one. Chrome no longer asks for a `fetch` handler before it offers the install. Don't
add one, or a cache, without a plan for updates; `installFiles.test.ts` fails if you do.

A new worker takes over at once (`skipWaiting`). `registerServiceWorker` registers it, but not in the desktop app nor
from Vite's dev server. To try it, use a build: `pnpm sandbox --stand-in`.

## Safe areas

The page has `viewport-fit=cover`, so it is drawn under a phone's notch and home bar too, and what is at an edge keeps clear of them
with `env(safe-area-inset-*)`, which is 0 anywhere else:

- The shell pads its top (`AppShell`), and the sidebar its own edges, with its background and art going on underneath.
- The page beside the sidebar pads its left and right (`[data-slot="sidebar-inset"]` in `index.css`), so nothing in it, a
  docked task included, adds those itself. This is for a phone on its side, which is wide enough for the desktop layout.
- The sidebar is wider by the left inset than `--sidebar-width`, which is what a drag of its edge changes and saves.
  In a window too narrow for it (`--sidebar-max` in `AppShell`) it is drawn narrower, so that the page keeps 480 px.
- A layer that floats over the page is `fixed inset-safe` (a utility in `index.css`) instead of `fixed inset-0`. Its backdrop
  stays `inset-0`.
- A window that fills the phone's screen (`APP_WINDOW_FRAME_CLASS`) pads its top and bottom. A dialog at the bottom of the screen
  has a bottom border as high as the home bar.
- What scrolls to the bottom edge adds the inset to its last padding.

`theme-color`, which a phone paints its status bar with, follows the theme (`useTheme.ts`, and the boot script in
`index.html` before that).

To see it without a phone, Chrome's protocol has `Emulation.setSafeAreaInsetsOverride`.

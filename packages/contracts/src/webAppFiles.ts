// What makes the web app installable on a phone or computer (docs/features/installed-app.md): the web app's build writes
// these files, its page names them, and the server gives them to anybody. A browser and its phone's icon service ask for
// them without the page's cookie.

export const MANIFEST_PATH = "/app.webmanifest";
/** At the root, as a service worker only covers the addresses beside and below its own. */
export const SERVICE_WORKER_PATH = "/service-worker.js";
export const APPLE_ICON_PATH = "/icons/apple-touch-icon.png";

/** The icons the manifest names. A `maskable` one is filled to its edges, for Android to cut its own shape out of. */
export const MANIFEST_ICONS = [
  { path: "/icons/icon-192.png", size: 192, purpose: "any" },
  { path: "/icons/icon-512.png", size: 512, purpose: "any" },
  { path: "/icons/maskable-192.png", size: 192, purpose: "maskable" },
  { path: "/icons/maskable-512.png", size: 512, purpose: "maskable" },
] as const;

/** All of them: the only files of the web app that need no sign-in. They say nothing but the product's name. */
export const INSTALL_FILES: readonly string[] = [
  MANIFEST_PATH,
  SERVICE_WORKER_PATH,
  APPLE_ICON_PATH,
  ...MANIFEST_ICONS.map(({ path }) => path),
];

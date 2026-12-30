// Makes the web app installable, and is where a phone's notifications will arrive. It has no `fetch` handler and opens no
// cache on purpose: pages, the API and live updates then go to the server as if it weren't here, so an installed app is
// never on an older version than the server (docs/features/installed-app.md).

// A new version takes over at once rather than when the last page closes, which on a phone may be days.
self.addEventListener("install", () => self.skipWaiting());

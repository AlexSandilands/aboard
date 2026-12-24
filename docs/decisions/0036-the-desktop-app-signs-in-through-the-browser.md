# 0036 The desktop app signs in to Cortex through the browser, as a browser device of its own

Status: Accepted. Amended by [0051](0051-one-permission-says-which-devices-manage-cortex.md): the app starts without the
permission to manage Cortex, and says which runner it is beside.

Amends [0026](0026-cortex-sign-in-and-devices.md) (two more open paths, and a browser device that isn't a browser).

## Context

The desktop app can show the boards on a Cortex as well as the ones on its own computer (#350). A Cortex page needs the
owner's session, and the owner signs in with WorkOS AuthKit and a passkey ([0026](0026-cortex-sign-in-and-devices.md)).
Passkeys aren't reliable in an Electron window on Linux: the platform authenticator and the browser's passkey manager
aren't there, and a security key may not be offered. So the WorkOS page must never open inside the app.

The app's pages are Cortex's own web app, which does everything with the session cookie: approving a task, changing
settings. Only a `browser` device may do those.

## Decision

- **The app signs in through the normal browser**, where the passkey works. It never shows WorkOS's page or Cortex's
  sign-in in its window: navigating there shows the app's own page instead, with **Sign in with your browser**.
- **The app makes a secret** (32 random bytes) and listens on `127.0.0.1`, on a port of its own choosing. It opens the
  browser at `/auth/app` with the secret's SHA-256, the port, a state it checks, and the computer's name.
- **The owner is asked, signed in or not**: "Let the desktop app on this computer sign in?". A browser that was signed in
  already says yes to nothing by itself. One that isn't signs in first, as usual, and comes back to the question.
- **A yes makes a code that works once, for a minute**, bound to the secret's hash. The browser is sent to
  `http://127.0.0.1:<port>/` with it. Only that address is ever sent to: the server builds it from the port alone, and the
  page's `form-action` allows nothing else. A no sends the browser back there too, so the app stops waiting.
- **The app trades the code and the secret at `/auth/app/token`** for a session. A code without the secret is worth
  nothing, and is spent by the wrong try as by the right one. Wrong tries count towards the address's ten failed sign-ins
  a minute. Both paths are open in the guard: the question checks the owner's browser itself, and the app has no
  credential yet when it trades.
- **The session is a `browser` device of its own**, named "<app> app on <computer>". It lasts 90 days like any browser,
  is listed under Browsers and apps, and is revoked by itself. The answer carries the signed cookie, which the app sets
  in its window's cookies: the trade happens outside the window, where a `Set-Cookie` header wouldn't reach them.
- **Signing out** on a Cortex page revokes it, as for any browser. From one of this computer's pages the app signs out
  for itself (it posts the sign-out with its cookie) and drops the cookie either way.

## Consequences

- A link someone else made, with their secret, sends its code to the owner's own computer, where they can't read it.
  Without the code, their secret opens nothing. A program on the owner's computer could listen on the port first; it
  could read the owner's cookies anyway.
- The question says what it is for and when to say yes, since the owner's yes is all that stands between a link and a
  session. It names the computer as the app sent it, which proves nothing; the device can be renamed and revoked.
- An app session is as strong as the owner's browser: it approves tasks and changes settings. That is what the app is
  for, so it isn't a narrower kind.
- A restart of Cortex drops the codes, and the app's waiting page says the sign-in didn't finish.

## Alternatives considered

- **WorkOS's page inside the app.** It works where passkeys do, which isn't Linux, and teaches the owner to type their
  sign-in into a window that isn't their browser.
- **A `client` device with a bearer token.** It can't approve or change settings, and the web app doesn't send bearer
  tokens.
- **A custom URL scheme (`aboard://`) for the answer.** It needs registering on each OS and package, and any app can
  claim it. A loopback port is what native apps use for OAuth (RFC 8252).
- **The device code flow, a code typed into the browser.** One step more for the owner, for no gain on one computer.

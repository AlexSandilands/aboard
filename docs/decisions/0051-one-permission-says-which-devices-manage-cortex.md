# 0051 One permission says which of the owner's devices manage Cortex

Status: Accepted. Decided with the owner on 2026-12-24 (Alex). Amended by
[0061](0061-one-list-of-commands-and-a-yes-on-the-board.md): the owner's terminal does what this covers too, one command at a time.

Amends [0026](0026-cortex-sign-in-and-devices.md), where every signed-in browser could do everything the owner can;
[0035](0035-any-mcp-app-connects-after-the-owners-sign-in.md), where signing in was enough to connect an app; and
[0036](0036-the-desktop-app-signs-in-through-the-browser.md), whose app gets a session of its own.

## Context

Cortex has one owner, and every browser and desktop app they sign in to could change all of it: remove a machine, print a
join code, hand out a credential, restore a backup over the boards, or move the server away. Signing in lasts 90 days, so
a phone, a work laptop or a borrowed computer signed in once could do all that for three months. Most of what such a
device is for is the boards.

Whatever closes this must not close out the owner. There is nobody else to let them back in.

## Decision

### The permission

- **A device either can manage Cortex or it can't.** One permission, on the device's row in `server.sqlite`
  (`devices.can_manage`), for the whole server. There are no roles and no finer switches.
- **Only a `browser` device can have it**: a browser or the desktop app. An agent, a machine and a connected app never do,
  and giving it to one is refused.
- **What it covers is the Server group of Settings, and Sail's automations and Agent controls.** Moving a project to another
  board is with the boards, as it can make one. The app's own settings,
  projects, tasks, source control and agents stay open on every signed-in device.
- **Pausing and resuming Sail stay open.** Whoever sees Sail do harm must be able to stop it from the nearest device.

### Who has it

- **A new device starts without it**, whichever browser let it in. Another device that has it allows it.
- **When no signed-in device has it, the next browser to sign in gets it.** That one rule covers the first device after setup,
  a permission that ran out with its 90 days, and one that was signed out.
- **The desktop app never gets it by signing in**, not even then. A browser that is signed in already says yes to the app, and
  nobody proves again that they are the owner. Otherwise a device without the permission could sign in an app of its own
  and have it.
- **Devices signed in at the update keep it.**
- **The last one can't be switched off.** Signing out of it is allowed, since the rule above covers it.
- **Signing in again in the same browser keeps its name and permission**, while it still has its old cookie. The cookie
  proves which device it was, and signing in proves the owner. After its 90 days that rarely helps: the browser drops the
  cookie, and the next device added clears the expired rows.
- **A setup link gives it**, as making one takes a shell on Cortex's own computer. So does `sign-in allow <id>` there, for
  when no device that has it is at hand.
- **With `local` sign-in, a page on this computer always has it.** Anyone there can read the database anyway.
- **A device whose cookie is from another sign-in setup doesn't count as having it.** After a new cookie secret, owner or
  address, or a move to another host, its cookie doesn't open anything, yet its row stays. Counted, it would keep the
  permission from the next sign-in with nobody able to use it. Each browser's row holds a mark of its setup. Its ask isn't
  shown either, and signing out the last device that does count says who gets the permission next.

### Where it is checked

- **On the server, at every request, from the row.** The guard asks `needsManage` (`http/managePaths.ts`) for each path,
  right after it knows who calls, and `parseBody` asks again once the body is here, as a sender can hold it back. Taking the
  permission away works from the next request.
- **Closed by default.** Whole path families are closed (`/api/devices`, `/api/sail`, `/api/fleet`, …) and what is open in
  them is listed by name. A test lists every route that writes by who may use it, and fails for one that is in no list.
- **Beside the check for the owner, never in its place.** Something open to every device of the owner's is still refused to
  a program.
- **The pages outside the API check too**: adding a passkey, connecting an app and allowing a server move here. Connecting
  an app now takes a browser signed in to Cortex itself, not only for the app.
- **The web app hides what the server refuses.** It is never the check. Until the server has said that this device can
  manage Cortex, also when it couldn't be asked, the web app switches off what takes it: controls that look usable and are
  then refused say less than a line that the check failed.

### Asking

- **A device without it can ask.** The ask is a time on its row, so asking twice is one ask, and signing out ends it.
- **It is no notification of a board's.** Boards have their own inboxes, and an ask is the server's: devices that can
  manage Cortex read the open asks with their session and show them in the bell and as a pop-up. Nothing has to be marked
  read or cleared up, and an answer on one device takes it off all of them.

## Consequences

- A new route under a closed family is refused to other devices until it is opened by name. A new family is open to every
  device of the owner's, so the test's list is where that gets decided.
- Writes to `/api/backup` were open to an agent's credential and to a program on a `local` Cortex's computer. They now take
  a page on a device that can manage Cortex. The scheduled backups are the server's own and don't change.
- **One answer comes back without it.** With `local` sign-in the browser returns from the new Cortex, another site, to
  `/api/server-moves/allowed`, so it doesn't count as a page of this server. The guard lets that path through, as its one-time
  state belongs to a move started here.
- A code for an app or a server move that was given out just before the permission was taken away still works until it
  expires, two minutes at most. A machine's join code lasts ten, unless a device that can manage Cortex deletes it. What came
  of either is in the lists, to disconnect, cancel or remove.
- Any device may fill in the time zone while the server has none (`POST /api/settings/time-zone`). Changing it takes the
  permission.
- `sign-in devices` can't tell a cookie from another sign-in setup, so it may list a device as able to manage that the
  server doesn't count. `sign-in allow` works all the same.
- An older copy of the server brings back the devices of its time, with the permission. Started on another host with the same
  sign-in setup, it may count one its owner no longer has, so signing in there gives nothing: `sign-in allow` does.
- The machine page's switch goes by what the app says of itself, which nothing checks. The row says so and names the device.
- Agents may still make and change recurring rules: what those make waits for approval.
- **It doesn't contain a device completely.** One without the permission can approve tasks and start agents, and an agent
  that runs on Cortex's own computer can reach what that computer's user can. The permission guards against a mistake, a
  lost phone and a page that acts by itself, not against somebody who can start agents on that computer.
- An older version reads the first board's copy of the devices and knows no permission: there every browser can do
  everything again.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| Ask for the passkey again before each change | Safer against an open laptop, but Tailscale and OpenID Connect have no such step to ask for, and it interrupts the owner on their own computer every day |
| Roles, or a switch for each page | One person owns the server. More to understand, with no case for "backups but not machines" |
| Give it to every new device, and let the owner take it away | The borrowed computer has it for as long as nobody thinks of it |
| No permission after the last device goes, only the command | Locks out whoever runs Cortex on a host with no easy shell |
| Let the browser that says yes to the desktop app pass its permission on | Signing the app in would be a quiet way to get it |
| Keep it in the session cookie | Taking it away would wait for the cookie to end |
| An ask as a notification on every board | One stale copy per board after an answer, and the notification switches could hide it |

# Notifications

The board tells you when something needs you, so you don't have to keep it open.

## What you're told about

- A T3 Code thread linked to a task is **waiting for input or approval**. A thread shared by several tasks (one
  session planning a batch) is announced once, listing its tasks, and shows as one row under **Needs attention**.
- A thread has **waited on you for 30 minutes**, so you hear about a reply that is still due, not only the moment it
  asked. It is the same thread that was announced above, and a second notice for it.
- An In Progress task has been **quiet for 24 hours** (no activity by anyone but Sail). Manual tasks, which are
  yours, are left alone.
- A task's **last blocker finished**, so it is ready to pick up (off until you switch it on).
- A linked pull request's **checks start failing**, or a reviewer **requests changes**.
- A **local review needs you**: its loop ended Stuck, Review failed or Needs review. A round that only asks the agent to fix things isn't announced.
- A **Sail run fails** or gives up.
- An **agent asks you to look at a task** (it is blocked, unsure, or has something ready to review). You decide when
  your agents do this, in your prompts or custom instructions, e.g. "after writing the plans, ask me to review them".
  The task also shows under **Needs attention** with what they asked, and a **Dismiss** button in its panel.
- A new [digest of what changed](digest.md) is ready.
- An agent **suggests a change** to one of your prompts or skills ([suggested changes](settings.md#suggested-changes)).
- An agent **drafts an automation** for you to review and import ([custom automations](custom-automations.md#asking-an-agent-for-one)).

A machine that [disconnects](fleet.md#when-a-machine-disconnects) isn't announced: its tasks show under **Needs
attention**.

Each change is announced once. A pull request or thread you link is not announced for the state it already
has; only for what changes after.

## The inbox

The bell in the board's header shows how many are unread. Click it to see them, newest first. Click one to
open its task and mark it read, filter by group (Agents, Tasks, PRs, Reviews, Sail, Suggestions; only the groups you
have something in show), or use **Mark all read**.

Notifications clear themselves when what they told you about is over. They are marked read when the thread stops
waiting, the checks pass or the pull request is merged or closed, the reviewer's decision changes, the agent's
request is dismissed, or the task is Done or archived. A notice that a thread has waited is read when the thread stops
waiting; one that a task is quiet, when anyone but Sail touches the task; and one that a last blocker finished, when
the task is Done or archived. Read ones stay, dimmed, for 7 days after you read them, and unread ones for 30.

## Pop-ups

In the desktop app, a pop-up appears when you're not looking at the board; clicking it brings the window
forward and opens the task. The taskbar button shows the unread count (a red circle, `9+` past nine), and the
tray icon gets a red dot while anything is unread.

In a browser, open **Settings → Board → Notifications** and choose **Allow in this browser**. Pop-ups then come from
one tab, and only while you're not looking at the board. The tab's icon shows the count too.

## Settings

**Settings → Board → Notifications** has a switch for each type, including the three reminders: **A thread has waited on
me for 30 min**, **In Progress work is quiet for 24 h** and **A task's last blocker finished**. They used to be the
Sail automations *Remind me about stuck tasks* and *Unblock dependents*; they need no agent and no Sail
switch, work in every project, and aren't held back by Pause Sail. Everything is on except **Sail updates**
(digests) and **A task's last blocker finished**, which are news rather than something that needs you. When you
upgraded, each reminder started on only if its automation was on somewhere, so nothing new started talking to you. A type that is off isn't recorded at all,
in the inbox or as a pop-up. **Mute during quiet hours** keeps pop-ups quiet while Sail's quiet hours are on (by the
board's [time zone](hosting.md#its-time-zone) when it is in the cloud); the
notifications still wait in the inbox.

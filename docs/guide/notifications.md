# Notifications

The board tells you when something needs you, so you don't have to keep it open.

## What you're told about

- A T3 Code thread linked to a task is **waiting for input or approval**. A thread shared by several tasks (one
  session planning a batch) is announced once, listing its tasks, and shows as one row under **Needs attention**.
- A thread has **waited on you for 30 minutes**, so you hear about a reply that is still due, not only the moment it
  asked. It is the same thread that was announced above, and a second notice for it.
- An In Progress task has been **quiet for 24 hours** (no activity by anyone but Sail). Manual tasks, which are
  yours, are left alone.
- A task's **last blocker finished**, so it is ready to pick up (off until you switch on **Other news**).
- A linked pull request's **checks start failing**, or a reviewer **requests changes**.
- A **local review needs you**: its loop ended Stuck, Review failed or Needs review. A round that only asks the agent to fix things isn't announced.
- A **Sail run fails** or gives up.
- An **agent asks you to look at a task** (it is blocked, unsure, or has something ready to review). You decide when
  your agents do this, in your prompts or custom instructions, e.g. "after writing the plans, ask me to review them".
  The task also shows under **Needs attention** with what they asked, and an **×** to dismiss it in its panel.
- **Tasks wait for your yes to start**: an agent turned Sail on for them, and they need [your approval](hosting.md#approving-tasks). You get
  one for all of them, half a minute after the last, and it opens the list where you say yes.
- An agent **approved tasks with your yes**, on a machine where you [let agents do that](hosting.md#saying-yes-in-a-chat). You get one each
  time, naming the tasks, and it has no switch.
- An agent **suggests a change** to one of your prompts or skills ([suggested changes](settings.md#suggested-changes)).
- An agent **writes an automation**, or a change to one, for you to say yes to ([custom automations](custom-automations.md#asking-an-agent-for-one)).

- A **device asks to manage Cortex** ([who can](hosting.md#who-can-manage-cortex)). It stays on top of the inbox, with **Allow** and
  **Not now**, on every device that can manage Cortex until one of them answers. Until then those devices also show a dot on
  the **Settings** button, and the number waiting beside **Settings → Sign-in & devices**. It has no switch of its own.
- A **command waits for your yes**: one from a terminal that can't be undone, or an agent's that changes how your server works
  ([when](command-line.md#when-a-command-waits-for-your-yes)). It stays on top of the inbox and under **Needs attention**, on every
  device that can manage Cortex, until you answer or an hour has passed. It has no switch of its own either.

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
waiting; one that a task is quiet, when anyone but Sail touches the task; one that a last blocker finished, when
the task is Done or archived; and one that tasks wait for your yes, when none waits any more. Read ones stay, dimmed, for 7 days after you read them, and unread ones for 30.

## Pop-ups

In the desktop app, a pop-up appears when you're not looking at the board; clicking it brings the window
forward and opens the task. The taskbar button shows the unread count (a red circle, `9+` past nine), and the
tray icon gets a red dot while anything is unread. On a Mac the count is on the Dock icon, and the menu bar icon gets a dot.

In a browser, allow them first: switch on **Settings → General → Notifications → Pop-ups in this browser** and say yes when the
browser asks. If the browser blocks them, the row says how to allow them. Pop-ups then come from one tab, and only while you're not looking at the board. The tab's icon shows the count too.

## Settings

**Settings → General → Notifications** has six switches:

- **Pop-ups in this browser** (**Pop-ups on this computer** in the desktop app) is for this device only. Off, it only stops the pop-ups here; the bell still lists
  everything.
- **An agent needs you**: a thread or session waits for you, an agent asks you to look, a review needs you, an agent suggests a change
  or an automation, or tasks wait for your yes to start.
- **Pull requests**: checks fail, changes are requested, or one is ready for your approval.
- **Sail ran into trouble**: a run failed or gave up.
- **Work has gone quiet**: an In Progress task had no activity for 24 hours.
- **Other news**: Sail's updates, and a task whose last blocker finished. It starts off, as none of it needs you.

The last five are the same on every device. What is off isn't recorded at all, in the inbox or as a pop-up. Each kind of notification
used to have a switch of its own: a group is on if you had any of its kinds on. News about your backups is always shown.

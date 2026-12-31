# The setup guide

Board task: #462.

Someone who has just installed the app lands on an empty board and more Settings than they need. The guide takes them
through the few things that matter, one at a time, in a window over the board. Everything in it can be skipped, and it
can be run again. What was skipped is marked in Settings until it is done.

## How it works

The first question is **Who starts your agents?** The answer, `path`, decides the steps:

| Step | I do (`me`) | Sail does (`sail`) | The same in Settings |
| --- | --- | --- | --- |
| Agents | yes | yes | Providers |
| GitHub | yes | yes | Source control & issues |
| Projects | yes | yes | Projects |
| Sail | no | yes | Automations and Agent controls |

- **What is there already isn't asked.** The guide goes from one step that isn't done to the next (`nextPlace`). GitHub
  isn't even counted as a step where it was connected before the guide got there.
- **The end** gives the first prompt to paste, says what happens then, and lists what was skipped, each with **Set up**.
  It promises only what is switched on and there (`end.logic.ts`): nothing about pull requests for a project with no
  repository on a git host, and it says so when Sail is paused. That a folder has no git, where Sail does one task at a time,
  is said by name only once its machine said so: a repository without an `origin` has no address on the board either.
  Where the agent's machine isn't [trusted](cortex.md#machine-trust), as by default on a Cortex in the cloud, it says first
  that the task waits for the user's approval, or for their move to Planned (`agentsTrust`): a flag alone starts nothing.
  **You're ready** is for when every step is known to be done; one that isn't known yet is called neither done nor missing.
- **One step on its own.** Opened from Settings, from the end or from the warning on Sail's step, a step goes back to where
  it was opened. `?step=` and `?from=` in the address say where the guide is, so the browser's Back works too, and so does
  coming back from GitHub. `?set=` is what was picked on Sail's step and not switched on yet, so a visit to a missing step,
  or to GitHub, doesn't lose it.
- **Leaving a step while it works.** What a step still does goes on, and a project that couldn't be added is said in a toast,
  but only the step that is open moves the guide on (`isHere`).
- **Opening by itself** (`OpensItself`). Once, over the bare board, on a server with no agents and no projects. Never over
  the desktop app's step for bringing old boards in, which is in Settings
  ([A first run's bring](board-moves.md#a-first-runs-bring)).

### What counts as set up

`GET /api/setup` (`services/setup.ts`) says of each thing whether it is `done`, `missing` or `unknown`. It goes by what is
really there, never by whether the guide was run, so it is right for someone who set things up in Settings.

| Thing | Done when |
| --- | --- |
| Agents | A switched-on provider has [the board's MCP server](mcp.md#board-access) on some machine, or an agent with a credential from Devices has called |
| GitHub | `gh` is signed in, or the [GitHub App](cortex.md#with-a-github-app) is connected |
| Projects | Any board has a project other than General |
| Sail | An automation is on or in Preview, on any board. A switch of an archived project or epic doesn't count, as it runs nothing |
| Backup | A backup is set up: GitHub or the host's bucket |

`unknown` is for a machine or GitHub that hasn't answered yet. Nothing is shown for it, so no mark flashes by at the start.

The server answers from what it already holds: every open board asks, so it waits for no machine and not for GitHub. The
events that can change the answer refetch it ([live sync](live-sync.md)), and so does coming back to the window.

Nothing says that `gh` was signed in at a terminal. So while GitHub isn't reached, being asked also has the server look at
`gh` again in the background, at most every few seconds (`lookAgainAtGh`). When that changed, it sends `integrations.changed`.
Reading how GitHub is reached (`GET /api/github-app`), as the GitHub step does, looks at `gh` too, and the answer is read again
after it.

### What reminds of it

`missingItems` is what is known to be missing, less what was silenced. Sail is in it only once **Sail does** was chosen.

- **Dots** on the Settings button, on each page in the settings list and in the phone's page menu. They show for someone who
  never opened the guide too. While a device
  [asks to manage Cortex](notifications.md#asks-to-manage-cortex), the button's one dot is that ask's instead.
- **The same dot for an agent that needs something** (`useProviderTrouble`, `providerTrouble`): Providers has it while a
  provider on a machine [needs the user](mcp.md#board-access), with a label that names the one ("Codex on engine has no board
  access") or counts several. A page that isn't set up says that instead (`pageMarks`), and silencing Agents while none is
  connected silences this too. The Settings button's label says all it stands for (`settingsMark`).
- **"Not set up yet"** at the top of such a page (`NotSetUp`), with **Set up**, which opens that one step, and **Don't remind
  me**, which takes the page's dot and this line away. Backups has no such line: its "Nothing is backed up" row says it,
  and has Don't remind me.
- **Settings › General › Setup**: Start, Continue or Open the guide, and **Change** for the path. Settings search finds both
  rows, and the command palette has **Open the setup guide**.
- **A button in the board's top bar** while two or more steps are missing, Backup not counted: **Set up**, and **Finish
  setup** once a path was chosen. Its × is for good. Where an open task or a small window leaves the bar no room it is
  left out. A phone has it as a row in the sidebar (`SidebarPhoneActions`); both read `useSetUpSuggestion`.

Only a device that [can manage Cortex](cortex.md#who-can-manage-cortex) has any of this, and not on an archived board.

What the user said is the setting `setupGuide` (`SetupGuide` in contracts): `path`, `quiet`, `buttonDismissed` and `opened`.
It is one for [every board](boards.md#what-the-boards-share), and goes into backups, so a server that is brought back
doesn't ask again.

### The steps

Each step is made of the parts its settings page has.

- **Agents** (`AgentsStep`, `agents/ConnectAgents.tsx`, `connectAgents.logic.ts`). Every offered agent app, on a machine or
  not; one that isn't there has **Get it**. **What connecting adds** names the machines, the config file and the skills
  folder, and nothing is written before **Connect**. The board's address goes only where the app is, but
  [its skills go to every machine](mcp.md#the-boards-skills), so those without the app are named too. While the machines, or
  what they have, can't be read, nothing can be connected, here or in Settings, as what it writes can't be said (`cantSay`). An agent only on machines that can't be asked now, as they are offline
  or need an update, says so instead of having a switch (`outOfReach`). T3 Code is optional. With no machine yet, on a new Cortex in the cloud,
  the step offers to [add a computer](fleet.md) first.
- **GitHub** (`GithubStep`, `GithubParts.tsx`). `gh auth login` where Cortex runs on this computer; connecting an app where it
  doesn't. GitHub sends the browser back to the guide when connecting started there ([Cortex](cortex.md#with-a-github-app)).
- **Projects** (`ProjectPicker`, `addProjects.logic.ts`). Ticks several folders, repositories first. Where this browser can't
  list folders it takes repository addresses. One that can't be added says why, and the rest still are. A line that is no
  address is said once the user leaves the box, as they do to press the button, and the step stays open for it.
- **Sail** (`SailStep`, `SailSet`). Hands-off is chosen beforehand, or Assist, with how many agents work at once. It
  only switches automations on, and names those that Assist would leave on. It warns when something Sail needs was skipped.

## Decisions

- **One question decides the path.** Who starts the agents is the real difference between the two ways to use the board.
- **Backup isn't a step.** The board works without one, so only its dot reminds of it.
- **Bringing old boards in isn't a step.** The desktop app's first run and the Boards page do that.
- **Really there, not "guide finished".** A flag would be wrong as soon as someone signs out of `gh` or removes an agent, and for
  everyone who used the app before the guide.
- **Asking before writing.** Connecting changes the agents' own config files on every machine that has them, so
  the guide and the switch on Providers both say what is written, and where, first.
- **A script of its own.** The window loads when it is opened; an open board only makes the one small read.

## Alternatives considered

| Option | Why not chosen |
| --- | --- |
| A checklist that stays on the board | More to read at once, and it takes room from the board. One step at a time was easier to follow |
| Pages of the desktop app's first run | A Cortex in the cloud has none, and it couldn't be run again |
| The button showing for a single missing step | One step is what the dots are for, and the button would then stay for most people |

## Code map

| File | What it does |
| --- | --- |
| `packages/contracts/src/setupGuide.ts` | The path, the things, their states, the setting |
| `apps/server/src/services/setup.ts`, `http/routes/setup.ts` | What is there |
| `apps/web/src/state/setup.ts` | Reading it |
| `apps/web/src/components/setup/setup.logic.ts` | The rules: steps, order, what is missing, when the button shows and the guide opens (tested) |
| `apps/web/src/components/setup/useSetupGuide.ts` | What this device shows, opening the guide, saving what was said |
| `apps/web/src/components/setup/GuideWindow.tsx`, `Frame.tsx`, `guide.ts` | The window at `/setup`, a screen's frame, where it goes next |
| `apps/web/src/components/setup/Choose.tsx`, `AgentsStep.tsx`, `GithubStep.tsx`, `ProjectsStep.tsx`, `SailStep.tsx`, `End.tsx` | The screens |
| `apps/web/src/components/setup/OpensItself.tsx`, `SetUpButton.tsx`, `SetupSection.tsx`, `NotSetUp.tsx` | Opening by itself, the top-bar button, General's rows, a page's line |

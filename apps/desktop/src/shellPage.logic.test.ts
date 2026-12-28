import { readFileSync } from "node:fs";
import { FIRST_RUN_FROM, LOGO_SVG, OLD_BOARDS_FIRST_RUN_PATH } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import {
  SHELL_ACTION_ORIGIN,
  shellActionOf,
  shellFormAddress,
  shellFormChoice,
  shellPageContent,
  shellPageUrl,
  type ShellPage,
  waitsForServer,
} from "./shellPage.logic.ts";

const cortexUrl = "https://cortex.example.com";
const html = (page: ShellPage) => decodeURIComponent(shellPageUrl(page, "Aboard").split(",")[1]!);

describe("the app's own pages", () => {
  it("offer Try again and choosing where the server runs when Cortex can't be reached", () => {
    const content = shellPageContent({ kind: "unreachable", cortexUrl, error: "timed out", canChoose: true });
    expect(content.title).toBe("Can't reach the server");
    expect(content.buttons.map((b) => b.action)).toEqual(["retry", "choose-again"]);
    expect(content.detail).toBe("timed out");
  });

  it("follow signing in through the browser", () => {
    const actions = (status: Extract<ShellPage, { kind: "sign-in" }>["status"]) =>
      shellPageContent({ kind: "sign-in", cortexUrl, status, error: null, canChoose: true }).buttons.map(
        (b) => b.action,
      );
    expect(actions("idle")).toEqual(["sign-in", "choose-again"]);
    expect(actions("waiting")).toEqual(["sign-in", "cancel-sign-in"]);
    for (const status of ["cancelled", "expired", "failed", "signed-out"] as const) {
      expect(actions(status)).toEqual(["sign-in", "choose-again"]);
    }
  });

  it("run no script, and keep what a server said from being markup", () => {
    const page = html({ kind: "unreachable", cortexUrl, error: "<script>alert(1)</script>", canChoose: true });
    expect(page).not.toContain("<script>");
    expect(page).toContain("&#60;script&#62;");
  });
});

// code-web-gemini R5: the first run doesn't name Cortex, so the pages after it don't either, and say each thing once.
describe("every page", () => {
  const pages: ShellPage[] = [
    { kind: "unreachable", cortexUrl, error: null, canChoose: true },
    { kind: "cortex-address", cloud: true, address: "", error: null, checking: false },
    { kind: "cortex-address", cloud: false, address: "", error: null, checking: false },
    { kind: "cortex-starting" },
    { kind: "cortex-stopped", error: null, canRestart: true, canChoose: true },
    { kind: "old-boards-export", status: "written", file: "/tmp/b.boards", lines: "" },
    ...(["idle", "waiting", "cancelled", "expired", "failed", "signed-out"] as const).map((status): ShellPage => ({
      kind: "sign-in",
      cortexUrl,
      status,
      error: null,
      canChoose: true,
    })),
  ];

  it("has the mark, the product's name and a policy that lets it run and load nothing", () => {
    const firstRun: ShellPage = { kind: "first-run", oldBoard: "/home/u/.board", platform: "linux" };
    for (const page of [...pages, firstRun]) {
      const text = html(page);
      expect(text).toContain(
        `content="default-src 'none'; style-src 'unsafe-inline'; form-action ${SHELL_ACTION_ORIGIN}"`,
      );
      expect(text).toContain(`<div class="brand"><span aria-hidden="true">${LOGO_SVG}</span><span>Aboard</span></div>`);
      expect(text).toContain('<svg class="sky" aria-hidden="true">');
      expect(text).not.toMatch(/<(script|img|link|iframe|object|image|use)\b|@import|\son\w+=|url\((?!#)/);
    }
  });

  it("says server, not Cortex", () => {
    for (const page of pages) {
      const { title, text, form } = shellPageContent(page);
      expect([page.kind, `${title} ${text}`]).not.toEqual([page.kind, expect.stringContaining("Cortex")]);
      expect(form?.placeholder ?? "").not.toContain("cortex");
    }
  });

  it("names the server it signs in to in the title, with nothing under it to repeat", () => {
    const idle = shellPageContent({ kind: "sign-in", cortexUrl, status: "idle", error: null, canChoose: true });
    expect(idle).toMatchObject({ title: "Sign in to cortex.example.com", text: "" });
    expect(html({ kind: "sign-in", cortexUrl, status: "idle", error: null, canChoose: true })).not.toContain("<p></p>");
  });
});

describe("their buttons", () => {
  it("are links to a reserved name, read back as actions", () => {
    expect(shellActionOf(`${SHELL_ACTION_ORIGIN}/retry`)).toBe("retry");
    expect(shellActionOf(`${SHELL_ACTION_ORIGIN}/sign-in`)).toBe("sign-in");
    expect(shellActionOf(`${SHELL_ACTION_ORIGIN}/rm-rf`)).toBeNull();
    expect(shellActionOf("https://cortex.example.com/retry")).toBeNull();
    expect(shellActionOf("not a url")).toBeNull();
  });
});

describe("the first run", () => {
  const firstRun = (over: Partial<Extract<ShellPage, { kind: "first-run" }>> = {}): ShellPage => ({
    kind: "first-run",
    oldBoard: null,
    platform: "linux",
    ...over,
  });

  it("offers three places in a form, This computer first, chosen and recommended, and nothing else on a new computer", () => {
    const content = shellPageContent(firstRun());
    expect(content.choices?.map((c) => [c.place, c.recommended ?? false])).toEqual([
      ["this-computer", true],
      ["cloud", false],
      ["elsewhere", false],
    ]);
    expect(content.notice).toBeNull();
    expect(content.buttons).toEqual([]);
    const page = html(firstRun());
    expect(page).toContain(`<form class="first-run" action="${SHELL_ACTION_ORIGIN}/choose" method="get">`);
    expect(page).toContain('<input type="radio" name="place" value="this-computer" id="place-this-computer" checked>');
    expect(page).toContain('<input type="radio" name="place" value="cloud" id="place-cloud">');
    expect(page).toContain('<button class="button primary" type="submit">Continue</button>');
    // No box, and no export, with no boards from before.
    expect(page).not.toContain('type="checkbox"');
    expect(page).not.toContain("export-old-boards");
    expect(page).not.toContain("<script");
  });

  it("shows one picture for the three places, which screen readers skip", () => {
    const page = html(firstRun());
    expect(page).toContain('<figure class="illustration" aria-hidden="true">');
    expect(page).toContain('<legend class="sr-only">Where the server runs</legend>');
    expect(page.match(/class="picture"/g)).toHaveLength(1);
    expect(page.match(/<g class="server">/g)).toHaveLength(1);
    // The boards from before are in it only when there are any.
    expect(page).not.toContain("Your old boards");
    expect(html(firstRun({ oldBoard: "/home/u/.board" }))).toContain("Your old boards");
    // Only the first run is wide: the other pages keep their one card, with Cortex over it.
    expect(page).not.toContain('<svg class="cortex"');
    expect(html({ kind: "cortex-starting" })).toContain('<main><svg class="cortex"');
  });

  it("moves the picture to the place chosen, then the one focused, then the one pointed at", () => {
    for (const oldBoard of [null, "/home/u/.board"]) {
      const page = html(firstRun({ oldBoard }));
      const rules = [...page.matchAll(/^main:has\((#[^)]+)\) \.picture\{(.*)\}$/gm)].map(
        (m) => [m[1]!, m[2]!] as const,
      );
      // As specific as each other, so their order decides.
      expect(rules.map(([when]) => when)).toEqual([
        ...["this-computer", "cloud", "elsewhere"].map((place) => `#place-${place}:checked`),
        ...["this-computer", "cloud", "elsewhere"].map((place) => `#choice-${place}:focus-within`),
        ...["this-computer", "cloud", "elsewhere"].map((place) => `#choice-${place}:hover`),
      ]);
      // Every place sets the same things, or a part would stay where the last one left it.
      const sets = rules.map(([, vars]) => [...vars.matchAll(/--[\w-]+(?=:)/g)].map((m) => m[0]).join());
      expect(new Set(sets).size).toBe(1);
      const used = new Set(
        [...page.matchAll(/var\((--(?:server|box|box-height|line|socket|here|cloud|elsewhere))\)/g)].map((m) => m[1]!),
      );
      expect([...used].sort()).toEqual(sets[0]!.split(",").sort());
      expect(new Set(rules.slice(0, 3).map(([, vars]) => vars)).size).toBe(3);
    }
  });

  it("moves nothing for someone who asked for less motion", () => {
    const css = html(firstRun()).split(".picture .here{")[1]!.split("</style>")[0]!;
    const [still, moving] = css.split("@media (prefers-reduced-motion:no-preference){");
    expect(still).not.toMatch(/transition|animation/);
    expect(moving).toContain("transition:transform");
    // The light on the line is only there while it moves.
    expect(still).toMatch(/\.light\{[^}]*opacity:0/);
  });

  it("has the web favicon as its mark", () => {
    const favicon = readFileSync(new URL("../../web/public/favicons/a-card.svg", import.meta.url), "utf8");
    expect(LOGO_SVG).toBe(favicon.trim());
  });

  // U13: one short line per option, and no jargon.
  it("says each place in one short line, without naming Cortex", () => {
    for (const choice of shellPageContent(firstRun({ oldBoard: "/home/u/.board", platform: "win32" })).choices!) {
      for (const line of [choice.text, choice.bring?.ticked, choice.bring?.unticked].filter(Boolean) as string[]) {
        expect(line).not.toMatch(/Cortex|runner/);
        expect(line.split(". ").length).toBeLessThanOrEqual(3);
      }
    }
  });

  it("says on Windows that the server here runs only while the app is open", () => {
    const text = (platform: string) => shellPageContent(firstRun({ platform })).choices![0]!.text;
    expect(text("win32")).toContain("Runs while the app is open");
    expect(text("linux")).not.toContain("while the app is open");
    const bring = shellPageContent(firstRun({ platform: "win32", oldBoard: "/home/u/.board" })).choices![0]!.bring!;
    expect(bring.ticked).toContain("Runs while the app is open");
    expect(bring.unticked).toContain("Runs while the app is open");
  });

  // Alex's notes on #3: This computer and bringing the old boards in were two choices that both ran the server here.
  it("brings the boards from before in with This computer, by a box ticked at first, and exports them for elsewhere", () => {
    const content = shellPageContent(firstRun({ oldBoard: "/home/u/.board" }));
    expect(content.notice).toBeNull();
    expect(content.choices?.map((c) => c.place)).toEqual(["this-computer", "cloud", "elsewhere"]);
    const [here, cloud, elsewhere] = content.choices!;
    expect(here!.bring).toEqual({
      label: "Bring in my old boards",
      ticked: "Your old boards come in once you confirm in Settings.",
      unticked: "Starts with an empty board. The old boards' folder is left as it is.",
    });
    expect([here!.exportOldBoards, cloud!.exportOldBoards, elsewhere!.exportOldBoards]).toEqual([
      undefined,
      true,
      true,
    ]);
    expect(content.buttons).toEqual([]);
    const page = html(firstRun({ oldBoard: "/home/u/.board" }));
    expect(page).toContain('<input type="checkbox" name="bring" id="bring" checked>Bring in my old boards');
    expect(page.match(new RegExp(`href="${SHELL_ACTION_ORIGIN}/export-old-boards"`, "g"))).toHaveLength(2);
  });

  it("offers to keep this computer connected only where it can, unticked", () => {
    expect(html(firstRun())).not.toContain('name="keep"');
    expect(html(firstRun({ offersKeep: true }))).toContain('<input type="checkbox" name="keep"><span>');
  });

  it("reads the place and the box back from the form's submission, the box only with This computer", () => {
    const sent = (query: string) => shellFormChoice(`${SHELL_ACTION_ORIGIN}/choose?${query}`);
    expect(sent("place=this-computer&bring=on")).toEqual({ place: "this-computer", bring: true, keep: false });
    expect(sent("place=this-computer")).toEqual({ place: "this-computer", bring: false, keep: false });
    expect(sent("place=cloud&bring=on")).toEqual({ place: "cloud", bring: false, keep: false });
    expect(sent("place=elsewhere")).toEqual({ place: "elsewhere", bring: false, keep: false });
    // Staying connected is about this computer, wherever the server is.
    expect(sent("place=cloud&keep=on")).toEqual({ place: "cloud", bring: false, keep: true });
    expect(sent("place=mars")).toBeNull();
    expect(sent("")).toBeNull();
    expect(shellFormChoice(`${SHELL_ACTION_ORIGIN}/connect?place=cloud`)).toBeNull();
    expect(shellFormChoice("https://cortex.example.com/choose?place=cloud")).toBeNull();
    for (const gone of ["choose-this-computer", "bring-old-boards", "choose-cloud", "choose-elsewhere"]) {
      expect(shellActionOf(`${SHELL_ACTION_ORIGIN}/${gone}`)).toBeNull();
    }
  });

  it("opens Settings marked as the first run's, which the row reads to take the starter board's place", () => {
    expect(OLD_BOARDS_FIRST_RUN_PATH).toBe(`settings/boards?from=${FIRST_RUN_FROM}#server.boards.old`);
  });

  it("follows an export of the old boards to a file", () => {
    const page = (status: "writing" | "written" | "failed") =>
      shellPageContent({ kind: "old-boards-export", status, file: "/home/u/x.boards", lines: "said" });
    expect(page("writing").busy).toBe(true);
    expect(page("writing").text).toContain("/home/u/x.boards");
    expect(page("written").buttons.map((b) => b.action)).toEqual(["show-old-boards-file", "choose-again"]);
    expect(page("written").detail).toBe("said");
    expect(page("failed").buttons.map((b) => b.action)).toEqual(["export-old-boards", "choose-again"]);
  });

  it("says why a choice changed nothing, beside the board from before", () => {
    expect(shellPageContent(firstRun()).notice).toBeNull();
    const notice = shellPageContent(
      firstRun({ refused: "The runner didn't stop.", oldBoard: "/home/u/.board" }),
    ).notice;
    expect(notice).toBe("The runner didn't stop. Nothing was changed.");
  });

  it("goes back unchanged when shown again from the tray after a choice", () => {
    const back = shellPageContent(firstRun({ back: true })).buttons;
    expect(back).toEqual([{ action: "retry", label: "Back" }]);
    expect(shellPageContent(firstRun({ oldBoard: "/home/u/.board", back: true })).buttons.map((b) => b.action)).toEqual(
      ["retry"],
    );
    expect(html(firstRun({ back: true }))).toContain(`<a class="button" href="${SHELL_ACTION_ORIGIN}/retry">Back</a>`);
  });

  it("asks a Cortex elsewhere's address in a form that needs no script, with the guide for the cloud", () => {
    const page = { kind: "cortex-address", cloud: true, address: "", error: null, checking: false } as const;
    expect(shellPageContent(page).buttons.map((b) => b.action)).toEqual(["open-hosting-guide", "choose-again"]);
    expect(shellPageContent({ ...page, cloud: false }).buttons.map((b) => b.action)).toEqual(["choose-again"]);
    const form = html(page);
    expect(form).toContain(`<form action="${SHELL_ACTION_ORIGIN}/connect" method="get">`);
    expect(form).toContain(`form-action ${SHELL_ACTION_ORIGIN}`);
    expect(form).not.toContain("<script");
  });

  // code-web-astra r2 R1: connecting also has this computer run the server's tasks, which the page must say.
  it("says that after sign-in this computer runs tasks for the server, for either place", () => {
    for (const cloud of [true, false]) {
      const page = { kind: "cortex-address", cloud, address: "", error: null, checking: false } as const;
      expect(shellPageContent(page).text).toBe(
        "After sign-in, this computer will run tasks for this server. If another device manages it, allow this app there first.",
      );
    }
  });

  it("keeps what was typed and says why an address wasn't taken", () => {
    const page = {
      kind: "cortex-address",
      cloud: false,
      address: '"><img src=x>',
      error: "Nothing answered at https://nope.example.com.",
      checking: false,
    } as const;
    expect(shellPageContent(page).form?.error).toContain("Nothing answered");
    expect(html(page)).toContain('aria-describedby="address-error"');
    expect(html(page)).toContain('value="&#34;&#62;&#60;img src=x&#62;"');
    const checking = shellPageContent({ ...page, checking: true });
    expect(checking.form).toMatchObject({ disabled: true, submit: "Checking…" });
    expect(checking.busy).toBe(true);
  });

  it("reads the address back from the form's submission, and only from it", () => {
    expect(shellFormAddress(`${SHELL_ACTION_ORIGIN}/connect?address=cortex.example.com`)).toBe("cortex.example.com");
    expect(shellActionOf(`${SHELL_ACTION_ORIGIN}/connect?address=x`)).toBe("connect");
    expect(shellFormAddress(`${SHELL_ACTION_ORIGIN}/retry?address=x`)).toBeNull();
    expect(shellFormAddress("https://cortex.example.com/connect?address=x")).toBeNull();
  });

  it("shows this computer's Cortex starting, and what to do when it didn't", () => {
    expect(shellPageContent({ kind: "cortex-starting" })).toMatchObject({ busy: true, buttons: [] });
    const page = { kind: "cortex-stopped", error: "Port 4319 is in use.", canRestart: true, canChoose: true } as const;
    const stopped = shellPageContent(page);
    expect(stopped.detail).toBe("Port 4319 is in use.");
    expect(stopped.buttons.map((b) => b.action)).toEqual(["restart-server", "choose-again", "open-logs"]);
  });

  it("offer no choice of where the server runs in a development shell, which only attaches to its Cortex", () => {
    const actions = (page: ShellPage) => shellPageContent(page).buttons.map((b) => b.action);
    expect(actions({ kind: "unreachable", cortexUrl, error: null, canChoose: false })).toEqual(["retry"]);
    expect(actions({ kind: "sign-in", cortexUrl, status: "cancelled", error: null, canChoose: false })).toEqual([
      "sign-in",
    ]);
    expect(actions({ kind: "cortex-stopped", error: null, canRestart: true, canChoose: false })).toEqual([
      "restart-server",
      "open-logs",
    ]);
  });
});

it("is over once a server runs only for the pages that say none does", () => {
  const pages: ShellPage[] = [
    { kind: "cortex-starting" },
    { kind: "cortex-stopped", error: null, canRestart: true, canChoose: true },
    { kind: "unreachable", cortexUrl, error: null, canChoose: true },
    // The user is choosing, or typing.
    { kind: "first-run", oldBoard: null, platform: "linux" },
    { kind: "cortex-address", cloud: false, address: "cor", error: null, checking: false },
    { kind: "sign-in", cortexUrl, status: "idle", error: null, canChoose: true },
  ];
  expect(pages.map(waitsForServer)).toEqual([true, true, true, false, false, false]);
});

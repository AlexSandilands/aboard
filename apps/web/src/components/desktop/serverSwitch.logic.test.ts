import type { BoardList, CurrentServerMove, DesktopBridge, ListedBoard, ServerMoveStage } from "@repo/contracts";
import { describe, expect, it } from "vitest";
import { bannerFollowAddress, serverSwitchBridgeOf, wholeServerMovedTo } from "./serverSwitch.logic";

const AT = "2026-12-29T01:00:00.000Z";
const NEW = "https://board.example.com";

const board = (id: string, over: Partial<ListedBoard> = {}): ListedBoard => ({
  id,
  name: id,
  color: 210,
  state: "archived",
  error: null,
  isDefault: false,
  createdAt: AT,
  lastUsedAt: null,
  archivedAt: AT,
  taskCount: 3,
  folder: `/data/boards/${id}`,
  path: `/b/${id}/`,
  ...over,
});
const went = (id: string, to = NEW, state: "moving" | "moved" = "moved") => board(id, { moved: { state, to, at: AT } });
const running = board("running1", { state: "open", archivedAt: null });
const list = (...boards: ListedBoard[]): BoardList => ({ boards, current: "mainmain", canManage: false });

const all = { canChoose: true, canFollow: true };
const moveAt = (stage: ServerMoveStage) =>
  ({ move: { stage }, arrived: null, movedTo: null }) as unknown as CurrentServerMove;

describe("whether the whole server moved", () => {
  it("did when every board went to one address, whatever was archived before", () => {
    expect(wholeServerMovedTo(list(went("mainmain")))).toBe(NEW);
    expect(wholeServerMovedTo(list(went("mainmain"), went("personal"), board("oldwork1")))).toBe(NEW);
  });

  it("didn't when a board runs here, or went somewhere else by itself", () => {
    expect(wholeServerMovedTo(list(went("mainmain"), running))).toBeNull();
    expect(wholeServerMovedTo(list(went("mainmain"), went("personal", "https://other.example.com")))).toBeNull();
    // How a board that moved alone named the board it became, or the machine.
    expect(wholeServerMovedTo(list(went("mainmain", `${NEW}/b/abc/`)))).toBeNull();
    expect(wholeServerMovedTo(list(went("mainmain", "studio-mac")))).toBeNull();
  });

  it("hasn't yet while a board is still moving, or for a board that is only archived", () => {
    expect(wholeServerMovedTo(list(went("mainmain", NEW, "moving")))).toBeNull();
    expect(wholeServerMovedTo(list(went("mainmain"), went("personal", NEW, "moving")))).toBeNull();
    expect(wholeServerMovedTo(list(board("mainmain")))).toBeNull();
  });
});

describe("what the banner offers", () => {
  const moved = list(went("mainmain"));

  it("is to switch the app, for the owner and for anyone else", () => {
    expect(bannerFollowAddress(moved, all, null)).toBe(NEW);
    expect(bannerFollowAddress(moved, all, moveAt("done"))).toBe(NEW);
    expect(bannerFollowAddress(moved, all, { move: null, arrived: null, movedTo: null })).toBe(NEW);
  });

  it("stays the link in a browser, an older app, a development shell, and an app that runs the server", () => {
    expect(bannerFollowAddress(moved, null, null)).toBeNull();
    expect(bannerFollowAddress(moved, { canChoose: false, canFollow: false }, null)).toBeNull();
    expect(bannerFollowAddress(moved, { canChoose: true, canFollow: false }, null)).toBeNull();
  });

  it("stays the link until the owner has finished the move here, and until that is known", () => {
    expect(bannerFollowAddress(moved, all, moveAt("verifying"))).toBeNull();
    expect(bannerFollowAddress(moved, all, moveAt("rolling-back"))).toBeNull();
    expect(bannerFollowAddress(moved, all, undefined)).toBeNull();
  });
});

it("finds the app's methods only when it has all three", () => {
  const methods = { getServerChoice: () => {}, chooseServer: () => {}, followMovedServer: () => {} };
  const older = { getServerChoice: methods.getServerChoice } as unknown as DesktopBridge;
  expect(serverSwitchBridgeOf(null)).toBeNull();
  expect(serverSwitchBridgeOf(older)).toBeNull();
  expect(serverSwitchBridgeOf(methods as unknown as DesktopBridge)).toBe(methods);
});

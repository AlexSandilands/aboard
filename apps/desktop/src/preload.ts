// Sandboxed preload: only `electron`'s renderer modules are available, and it must bundle to CommonJS.
import type {
  DesktopAppearanceAnswer,
  DesktopAppearanceAsk,
  DesktopBoards,
  DesktopBridge,
  DesktopFollowResult,
  DesktopKeepConnected,
  DesktopNotification,
  DesktopPageAnswer,
  DesktopPageAsk,
  DesktopReleaseList,
  DesktopServerChoice,
  DesktopThisComputer,
  DesktopUpdateState,
  DesktopUseThisComputerResult,
  DesktopWhatsNew,
} from "@repo/contracts";
import { contextBridge, ipcRenderer } from "electron";
import {
  APPEARANCE_ANSWER_CHANNEL,
  APPEARANCE_ASK_CHANNEL,
  BOARD_SHOWN_CHANNEL,
  BOARDS_CHANNEL,
  CANCEL_CORTEX_SIGN_IN_CHANNEL,
  CANCEL_KEEP_CONNECTED_CHANNEL,
  CHECK_FOR_UPDATES_CHANNEL,
  CHOOSE_SERVER_CHANNEL,
  FOLLOW_MOVED_SERVER_CHANNEL,
  GET_BOARDS_CHANNEL,
  GET_KEEP_CONNECTED_CHANNEL,
  GET_SERVER_CHOICE_CHANNEL,
  GET_THIS_COMPUTER_CHANNEL,
  USE_THIS_COMPUTER_CHANNEL,
  SHOW_BOARD_CHANNEL,
  SIGN_IN_TO_CORTEX_CHANNEL,
  DISMISS_WHATS_NEW_CHANNEL,
  GET_UPDATE_STATE_CHANNEL,
  GET_WHATS_NEW_CHANNEL,
  INSTALL_UPDATE_CHANNEL,
  LIST_RELEASES_CHANNEL,
  NOTIFICATION_CLICK_CHANNEL,
  NOTIFY_CHANNEL,
  SET_BACKGROUND_CHANNEL,
  SET_BADGE_CHANNEL,
  OPEN_RELEASE_NOTES_CHANNEL,
  SET_AUTO_CHECK_UPDATES_CHANNEL,
  SET_INSIDERS_CHANNEL,
  SET_KEEP_CONNECTED_CHANNEL,
  SET_SHOW_RELEASE_NOTES_CHANNEL,
  SET_THEME_CHANNEL,
  REPORT_START_CHANNEL,
  UPDATE_STATE_CHANNEL,
  WHATS_NEW_CHANNEL,
} from "./ipc.ts";

/** Answers what the command line asks about the look. A page that is still loading gets the asks once it listens. */
let answerAsk: ((ask: DesktopAppearanceAsk) => DesktopAppearanceAnswer) | null = null;
let waitingAsks: DesktopPageAsk[] = [];

function passOn({ id, ask, until }: DesktopPageAsk): void {
  // The command line has given up by now, and says that nothing changed.
  if (!answerAsk || Date.now() > until) return;
  let answer: DesktopAppearanceAnswer;
  try {
    answer = answerAsk(ask);
  } catch (error) {
    answer = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  ipcRenderer.send(APPEARANCE_ANSWER_CHANNEL, { id, answer } satisfies DesktopPageAnswer);
}

ipcRenderer.on(APPEARANCE_ASK_CHANNEL, (_event, asked: DesktopPageAsk) => {
  if (answerAsk) passOn(asked);
  else waitingAsks.push(asked);
});

const bridge: DesktopBridge = {
  setTheme: (theme) => ipcRenderer.send(SET_THEME_CHANNEL, theme),
  setBackgroundColor: (color) => ipcRenderer.send(SET_BACKGROUND_CHANNEL, color),
  notify: (notification) => ipcRenderer.send(NOTIFY_CHANNEL, notification),
  setBadge: (badge) => ipcRenderer.send(SET_BADGE_CHANNEL, badge),
  onNotificationClick(listener) {
    const handler = (_event: unknown, notification: DesktopNotification) => listener(notification);
    ipcRenderer.on(NOTIFICATION_CLICK_CHANNEL, handler);
    return () => void ipcRenderer.removeListener(NOTIFICATION_CLICK_CHANNEL, handler);
  },
  getUpdateState: () => ipcRenderer.invoke(GET_UPDATE_STATE_CHANNEL) as Promise<DesktopUpdateState>,
  onUpdateState(listener) {
    const handler = (_event: unknown, state: DesktopUpdateState) => listener(state);
    ipcRenderer.on(UPDATE_STATE_CHANNEL, handler);
    return () => void ipcRenderer.removeListener(UPDATE_STATE_CHANNEL, handler);
  },
  checkForUpdates: () => ipcRenderer.send(CHECK_FOR_UPDATES_CHANNEL),
  installUpdate: () => ipcRenderer.send(INSTALL_UPDATE_CHANNEL),
  setAutoCheckUpdates: (enabled) => ipcRenderer.send(SET_AUTO_CHECK_UPDATES_CHANNEL, enabled),
  setInsiders: (enabled) => ipcRenderer.send(SET_INSIDERS_CHANNEL, enabled),
  openReleaseNotes: () => ipcRenderer.send(OPEN_RELEASE_NOTES_CHANNEL),
  getWhatsNew: () => ipcRenderer.invoke(GET_WHATS_NEW_CHANNEL) as Promise<DesktopWhatsNew>,
  listReleases: () => ipcRenderer.invoke(LIST_RELEASES_CHANNEL) as Promise<DesktopReleaseList>,
  dismissWhatsNew: (stopShowing) => ipcRenderer.send(DISMISS_WHATS_NEW_CHANNEL, stopShowing),
  setShowReleaseNotes: (enabled) => ipcRenderer.send(SET_SHOW_RELEASE_NOTES_CHANNEL, enabled),
  onWhatsNew(listener) {
    const handler = (_event: unknown, whatsNew: DesktopWhatsNew) => listener(whatsNew);
    ipcRenderer.on(WHATS_NEW_CHANNEL, handler);
    return () => void ipcRenderer.removeListener(WHATS_NEW_CHANNEL, handler);
  },
  onAppearanceAsk(listener) {
    answerAsk = listener;
    const asks = waitingAsks;
    waitingAsks = [];
    for (const asked of asks) passOn(asked);
    return () => {
      if (answerAsk === listener) answerAsk = null;
    };
  },
  getBoards: () => ipcRenderer.invoke(GET_BOARDS_CHANNEL) as Promise<DesktopBoards>,
  onBoards(listener) {
    const handler = (_event: unknown, boards: DesktopBoards) => listener(boards);
    ipcRenderer.on(BOARDS_CHANNEL, handler);
    return () => void ipcRenderer.removeListener(BOARDS_CHANNEL, handler);
  },
  showBoard: (choice) => ipcRenderer.send(SHOW_BOARD_CHANNEL, choice),
  boardShown: (choice) => ipcRenderer.send(BOARD_SHOWN_CHANNEL, choice),
  signInToCortex: () => ipcRenderer.send(SIGN_IN_TO_CORTEX_CHANNEL),
  cancelCortexSignIn: () => ipcRenderer.send(CANCEL_CORTEX_SIGN_IN_CHANNEL),
  getThisComputer: () => ipcRenderer.invoke(GET_THIS_COMPUTER_CHANNEL) as Promise<DesktopThisComputer>,
  useThisComputer: (code) =>
    ipcRenderer.invoke(USE_THIS_COMPUTER_CHANNEL, code) as Promise<DesktopUseThisComputerResult>,
  getServerChoice: () => ipcRenderer.invoke(GET_SERVER_CHOICE_CHANNEL) as Promise<DesktopServerChoice>,
  chooseServer: () => ipcRenderer.send(CHOOSE_SERVER_CHANNEL),
  followMovedServer: (address) =>
    ipcRenderer.invoke(FOLLOW_MOVED_SERVER_CHANNEL, address) as Promise<DesktopFollowResult>,
  getKeepConnected: () => ipcRenderer.invoke(GET_KEEP_CONNECTED_CHANNEL) as Promise<DesktopKeepConnected | null>,
  setKeepConnected: (on) => ipcRenderer.send(SET_KEEP_CONNECTED_CHANNEL, on),
  cancelKeepConnected: () => ipcRenderer.send(CANCEL_KEEP_CONNECTED_CHANNEL),
  reportStart: (times) => ipcRenderer.send(REPORT_START_CHANNEL, times),
};

contextBridge.exposeInMainWorld("desktopBridge", bridge);

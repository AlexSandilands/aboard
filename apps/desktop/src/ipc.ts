/** IPC channel names shared by the main process and the preload (kept free of heavier imports). */
export const SET_THEME_CHANNEL = "desktop:set-theme";
export const SET_BACKGROUND_CHANNEL = "desktop:set-background";
export const NOTIFY_CHANNEL = "desktop:notify";
export const SET_BADGE_CHANNEL = "desktop:set-badge";
/** Main to page: the user clicked a notification. */
export const NOTIFICATION_CLICK_CHANNEL = "desktop:notification-click";
/** Page to main (invoke): the current update state. */
export const GET_UPDATE_STATE_CHANNEL = "desktop:get-update-state";
/** Main to page: the update state changed. */
export const UPDATE_STATE_CHANNEL = "desktop:update-state";
export const CHECK_FOR_UPDATES_CHANNEL = "desktop:check-for-updates";
export const INSTALL_UPDATE_CHANNEL = "desktop:install-update";
export const SET_AUTO_CHECK_UPDATES_CHANNEL = "desktop:set-auto-check-updates";
export const SET_INSIDERS_CHANNEL = "desktop:set-insiders";
export const OPEN_RELEASE_NOTES_CHANNEL = "desktop:open-release-notes";
/** Page to main (invoke): whether this launch opens the release notes (`DesktopWhatsNew`). */
export const GET_WHATS_NEW_CHANNEL = "desktop:get-whats-new";
/** Page to main (invoke): the published releases (`DesktopReleaseList`). */
export const LIST_RELEASES_CHANNEL = "desktop:list-releases";
export const DISMISS_WHATS_NEW_CHANNEL = "desktop:dismiss-whats-new";
export const SET_SHOW_RELEASE_NOTES_CHANNEL = "desktop:set-show-release-notes";
/** Page to main (invoke): Cortex's boards (`DesktopBoards`), asked again. */
export const GET_BOARDS_CHANNEL = "desktop:get-boards";
/** Main to page: the boards or the board on screen changed. */
export const BOARDS_CHANNEL = "desktop:boards";
export const SHOW_BOARD_CHANNEL = "desktop:show-board";
/** Page to main: which board its address names. */
export const BOARD_SHOWN_CHANNEL = "desktop:board-shown";
export const SIGN_IN_TO_CORTEX_CHANNEL = "desktop:sign-in-to-cortex";
export const CANCEL_CORTEX_SIGN_IN_CHANNEL = "desktop:cancel-cortex-sign-in";
/** Page to main (invoke), Cortex's pages only: this computer's runner (`DesktopThisComputer`). */
export const GET_THIS_COMPUTER_CHANNEL = "desktop:get-this-computer";
/** Page to main (invoke), Cortex's pages only: asks the user, then joins this computer's runner with a code. */
export const USE_THIS_COMPUTER_CHANNEL = "desktop:use-this-computer";
/** Page to main (invoke): whether this computer stays connected when the app is closed (`DesktopKeepConnected`). */
export const GET_KEEP_CONNECTED_CHANNEL = "desktop:get-keep-connected";
/** Page to main: switches it. The app asks the user itself before it turns it on. */
export const SET_KEEP_CONNECTED_CHANNEL = "desktop:set-keep-connected";
export const CANCEL_KEEP_CONNECTED_CHANNEL = "desktop:cancel-keep-connected";
/** Page to main: when it reached each stage of its start (`DesktopStartTimes`). */
export const REPORT_START_CHANNEL = "desktop:report-start";

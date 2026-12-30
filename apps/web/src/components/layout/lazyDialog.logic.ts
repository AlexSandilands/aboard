/** Where a LazyDialog is with its script. Closing the dialog changes none of it. */
export interface LazyDialogState<Script> {
  script: Script | null;
  status: "loading" | "failed" | "retrying" | "loaded";
}

export const lazyDialogStart = <Script>(script: Script | null): LazyDialogState<Script> => ({
  script,
  status: script === null ? "loading" : "loaded",
});

/** Whether to load the script now: only for a dialog that is open, and after a failure not until it is asked to. */
export const wantsScript = ({ status }: LazyDialogState<unknown>, open: boolean): boolean =>
  open && (status === "loading" || status === "retrying");

/** A load ended, with the script or, when it failed, null. */
export const scriptSettled = <Script>(script: Script | null): LazyDialogState<Script> => ({
  script,
  status: script === null ? "failed" : "loaded",
});

export const retryScript = <Script>(state: LazyDialogState<Script>): LazyDialogState<Script> => ({
  ...state,
  status: "retrying",
});

/** Whether the dialog that says the script couldn't be loaded is open, in place of the real one. */
export const showsFailure = ({ status }: LazyDialogState<unknown>, open: boolean): boolean =>
  open && (status === "failed" || status === "retrying");

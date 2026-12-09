// What a pasted image that doesn't load says (docs/features/attachments.md#on-a-connected-machine).

/**
 * Why the image isn't shown: one attached on the machine that holds the task is copied to the board after the
 * board reads the machine's log, so until then it is on its way; anything else is gone.
 */
export function missingImageText(machineName: string | null | undefined): string {
  return machineName ? `On ${machineName}, not here yet` : "Image missing";
}

import type { CommandCaller } from "./types.ts";

/**
 * Whose files a command line sends (`BoardBringing.startUpload`): nobody else goes on with one or names it in a command.
 * An agent with the owner's key is another than the owner.
 */
export const senderOf = ({ agent, deviceId }: Pick<CommandCaller, "agent" | "deviceId">): string =>
  `${agent ? "agent" : "owner"}:${deviceId ?? "local"}`;

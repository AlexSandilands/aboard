import { expect, it } from "vitest";
import { pipedConnectCommand } from "./devices.logic";

it("never puts a machine's credential in the command to paste", () => {
  expect(pipedConnectCommand("https://board.example.com")).toMatch(
    / connect https:\/\/board\.example\.com < credential\.txt$/,
  );
});

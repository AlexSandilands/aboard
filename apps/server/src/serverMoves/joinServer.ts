import type { JoinServerResult } from "@repo/contracts";
import type { AppContext } from "../app.ts";
import { AppError } from "../errors.ts";
import { instanceIdOf } from "../instance.ts";
import { createConnectionFile } from "../integrations/fleet/connectionFile.ts";
import { JoinError, joinBoard } from "../integrations/fleet/join.ts";
import { boardAddress } from "../integrations/fleetClient.ts";
import { logInfo, messageOf } from "../integrations/util.ts";

/**
 * A runner whose old local board migrated into a Cortex joins that Cortex with the code it was sent (#399), as
 * `<id>-server connect` would: the connection follows the file within seconds (outward.ts). Its pairings with the old
 * board go, as a machine works for one server. A runner already connected to that Cortex keeps its connection.
 */
export async function joinServer(
  { services }: Pick<AppContext, "services">,
  runnerHome: string,
  url: string,
  code: string,
): Promise<JoinServerResult> {
  const file = createConnectionFile(runnerHome);
  const current = file.read();
  let already = false;
  let joined: Awaited<ReturnType<typeof joinBoard>>;
  try {
    joined = await joinBoard(url, {
      code,
      machine: { instanceId: instanceIdOf(runnerHome), name: services.settings.get().machineName },
      admit: (instanceId) => {
        if (current?.board.instanceId === instanceId) {
          already = true;
          throw new JoinError("already");
        }
      },
    });
  } catch (error) {
    if (already) return { already: true };
    throw new AppError("CONFLICT", `Couldn't join ${url}: ${messageOf(error)}`);
  }
  file.write({ url: boardAddress(url), token: joined.token, board: joined.board });
  const unpaired = services.fleetAuth.revokeAll();
  logInfo(
    console,
    "fleet",
    `the board this machine worked for moved into ${joined.board.name}: connecting to it${unpaired ? `, unpaired ${unpaired}` : ""}`,
  );
  return { already: false };
}

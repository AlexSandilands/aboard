// Cortex's own settings, behind the orb: where it is, its clock, its version, and moving it.
import { type AppSettings, BRAND, canJoinAt, localTimeZone } from "@repo/contracts";
import type { ReactNode } from "react";
import { chooseServer, useServerChoice } from "~/components/desktop/useServerSwitch";
import { EditingControls } from "~/components/layout/OfflineBanner";
import { Button } from "~/components/ui/button";
import { clockOf } from "~/lib/boardClock.logic";
import { useUpdateSettings } from "~/state/mutations";
import { useSettingsSelect } from "~/state/queries";
import { DetailBody, DetailHeader, DetailSection } from "../agents/SplitCard";
import { plural } from "../fleet/fleet.logic";
import { MoveServerSection } from "../serverMove/MoveServerSection";
import { CommandSnippet, SettingsRow } from "../shell/settingsLayout";
import { ZonePicker } from "../ZonePicker";
import { Orb } from "./look";
import { CortexUpdateSection } from "./CortexUpdateSection";
import type { CortexHome } from "./machines.logic";
import type { CortexServer } from "./useCortex";
import type { SettingId } from "~/components/settings/shell/settingsIndex.logic";

const timeZoneOf = (settings: AppSettings) => settings.timeZone;

export function CortexDetail({
  home,
  count,
  server,
  back,
  onMoving,
}: {
  home: CortexHome;
  /** How many machines it has. */
  count: number;
  server: CortexServer;
  back?: ReactNode;
  /** A move started, at the address its owner allows it at when there is one. */
  onMoving: (allowUrl: string | null) => void;
}) {
  const canChoose = useServerChoice()?.canChoose === true;
  const zone = useSettingsSelect(timeZoneOf);
  const update = useUpdateSettings("Couldn't save the time zone");
  const here = localTimeZone();
  const elsewhere = zone === null || (zone !== undefined && clockOf(zone, here).named !== null);
  const { url } = server.joinAddress;
  const address = canJoinAt(url, server.joinAddress) ? url : null;
  return (
    <DetailBody>
      {back}
      <DetailHeader
        icon={<Orb home={home.icon} size={40} />}
        title="Cortex"
        subtitle={[home.line, BRAND.version, plural(count, "machine")].filter(Boolean).join(" · ")}
      />
      <DetailSection title="Server">
        <SettingsRow
          title="Address"
          description={
            address === null
              ? "Only this computer can open it so far."
              : home.icon === "cloud"
                ? "Open it in a browser to use your boards from anywhere."
                : "Other machines join at this address."
          }
          control={
            <>
              <div className="min-w-0 flex-1 @min-[32rem]/settings-row:w-72 @min-[32rem]/settings-row:flex-none">
                <CommandSnippet command={address ?? window.location.origin} />
              </div>
              {canChoose ? (
                <Button size="sm" variant="outline" aria-label="Change where the server runs" onClick={chooseServer}>
                  Change…
                </Button>
              ) : null}
            </>
          }
        />
        <EditingControls className="block">
          <div id={"board.time-zone" satisfies SettingId} className="scroll-mt-4">
            <SettingsRow
              id="board.time-zone.zone"
              title="Time zone"
              description="The clock for schedules, recurring tasks and Stats, on every board."
              status={
                elsewhere ? (
                  <button
                    type="button"
                    className="cursor-pointer rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => update.mutate({ timeZone: here })}
                  >
                    Use this browser&apos;s, {here}
                  </button>
                ) : null
              }
              control={<ZonePicker zone={zone ?? null} onPick={(timeZone) => update.mutate({ timeZone })} />}
            />
          </div>
        </EditingControls>
      </DetailSection>
      <CortexUpdateSection here={home.icon === "laptop"} />
      {/* The server's, so it works on an archived board too, as Devices and Boards do. */}
      <EditingControls ofServer>
        <MoveServerSection onStarted={onMoving} />
      </EditingControls>
    </DetailBody>
  );
}

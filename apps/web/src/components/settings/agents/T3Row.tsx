// T3 Code on a machine, as Settings › Providers and the setup guide's Agents step both show it.
import { type ReactNode, useState } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { cn } from "~/lib/utils";
import { useHoldsDraft } from "~/lib/drafts";
import { machineAnchor, useConnectMachineT3 } from "~/state/fleet";
import { PairingHelp } from "../cortex/ConnectT3Dialog";
import { asSentence } from "../fleet/fleet.logic";
import { SETTINGS_TEXT_WIDTH, SettingsLink, SettingsRow } from "../shell/settingsLayout";
import { StatusText } from "./BoardAccess";
import type { Standing } from "./providersPage.logic";

/** How a provider stands on a machine, with what there is to know or do about it under it. */
export const RowStatus = ({ standing: s }: { standing: Standing }) => (
  <>
    <StatusText line={{ tone: s.tone, text: [s.line, s.version].filter(Boolean).join(" · ") }} />
    {s.note ? <span className="mt-1 block max-w-xl break-words">{s.note}</span> : null}
    {s.machine.connection === "needs-update" ? (
      <span className="mt-1 block">
        <SettingsLink to={machineAnchor(s.machine.id)}>Update {s.machine.name}</SettingsLink>
      </span>
    ) : null}
  </>
);

/** T3 Code on a machine, with the box for its pairing link. */
export function T3Row({
  standing: s,
  title,
  description,
  primary,
  other,
  onConnected,
}: {
  standing: Standing;
  title: ReactNode;
  description?: string;
  /** The one links and search lead to. */
  primary: boolean;
  /** In place of the box for the link. */
  other?: ReactNode;
  onConnected?: () => void;
}) {
  const connect = useConnectMachineT3();
  const { machine } = s;
  const [asking, setAsking] = useState(false);
  const [link, setLink] = useState("");
  useHoldsDraft(link.trim() !== "");
  const [warning, setWarning] = useState<string | null>(null);
  const submit = () => {
    const value = link.trim();
    if (!value || connect.isPending) return;
    setWarning(null);
    connect.mutate(
      { id: machine.id, value },
      {
        // The link is single use: it is cleared whether or not it worked.
        onSettled: () => setLink(""),
        onSuccess: (result) => {
          setWarning(result.warning);
          setAsking(false);
          onConnected?.();
        },
      },
    );
  };
  const said = connect.error?.message ?? warning;
  return (
    <SettingsRow
      // Where links and search lead, as to a CLI's command.
      {...(primary ? { id: "agents.providers.t3-code.connection" } : {})}
      title={title}
      description={description}
      info={<PairingHelp name={machine.name} />}
      infoLabel="How to get a pairing link"
      status={<RowStatus standing={s} />}
      control={
        other ??
        (s.blocked !== null ? undefined : asking || !s.ready ? (
          <>
            <Input
              size="sm"
              type="password"
              spellCheck={false}
              autoComplete="off"
              className={SETTINGS_TEXT_WIDTH}
              placeholder="Pairing link"
              aria-label={`Pairing link for ${machine.name}`}
              value={link}
              onChange={(e) => setLink(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && submit()}
            />
            <Button size="sm" variant="outline" disabled={!link.trim() || connect.isPending} onClick={submit}>
              {connect.isPending ? "Connecting…" : "Connect"}
            </Button>
          </>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setAsking(true)}>
            Reconnect
          </Button>
        ))
      }
    >
      {said ? (
        <p
          role="status"
          className={cn(
            "mt-2 max-w-xl text-xs break-words",
            connect.error
              ? "text-destructive light:text-destructive-foreground"
              : "text-warning light:text-warning-foreground",
          )}
        >
          {asSentence(said)}
        </p>
      ) : null}
    </SettingsRow>
  );
}

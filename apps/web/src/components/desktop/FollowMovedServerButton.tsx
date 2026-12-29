import { Button } from "~/components/ui/button";
import { useFollowMovedServer } from "./useServerSwitch";

/** Switch this app to it: in place of the link to a moved server, which would open the browser and leave the app behind. */
export function FollowMovedServerButton({ address }: { address: string }) {
  const follow = useFollowMovedServer();
  return (
    <Button size="xs" busy={follow.isPending} onClick={() => follow.mutate(address)}>
      Switch this app to it
    </Button>
  );
}

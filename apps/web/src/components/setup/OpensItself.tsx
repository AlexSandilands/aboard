import { useLocation } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { useSelectedTaskId } from "~/components/board/boardNavigation";
import { opensItself } from "./setup.logic";
import { useOpenGuide, useSetup } from "./useSetupGuide";

/**
 * Opens the setup guide by itself on a server with nothing set up, once: the window says it has opened. Only over the
 * bare board, so never over the desktop app's step for bringing old boards in, which is in Settings.
 */
export function OpensItself() {
  const setup = useSetup();
  const onBoard = useLocation({ select: (location) => location.pathname === "/" });
  const task = useSelectedTaskId();
  const open = useOpenGuide();
  const due = onBoard && task === null && setup !== null && opensItself(setup.guide, setup.status);
  // Once for this page too: a server that wouldn't save it must not get the window back on every close.
  const did = useRef(false);
  useEffect(() => {
    if (!due || did.current) return;
    did.current = true;
    void open("choose");
  }, [due, open]);
  return null;
}

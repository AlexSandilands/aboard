// The setup guide's Projects step: several at once, by their folders, or by repository address where this browser has no
// folders to list.
import { useState } from "react";
import { useCanBrowseFolders } from "~/components/command/useFolderBrowse";
import { asSentence } from "~/components/settings/fleet/fleet.logic";
import { Callout } from "~/components/settings/fleet/parts";
import { addLabel, type ToAdd } from "./addProjects.logic";
import { Frame } from "./Frame";
import { useGuide } from "./guide";
import { FolderTicks, type NotAdded, RepositoryAddresses, useAddProjects } from "./ProjectPicker";

export function ProjectsStep() {
  const { path, status, goOn } = useGuide();
  const sail = path === "sail";
  const folders = useCanBrowseFolders();
  const { busy, addAll } = useAddProjects();
  const [picked, setPicked] = useState<ToAdd[]>([]);
  const [failed, setFailed] = useState<NotAdded[]>([]);
  const some = status?.projects === "done";
  const add = async () => {
    const left = await addAll(picked);
    setFailed(left);
    // Those that weren't added stay ticked, to try again or leave out.
    setPicked(picked.filter(({ name }) => left.some((one) => one.name === name)));
    if (left.length === 0) await goOn("projects");
  };
  return (
    <Frame
      id="projects"
      title={some ? "Add projects" : "Add your projects"}
      line={
        folders
          ? sail
            ? "Pick their folders on this computer. In a git repository, each task gets a copy of its own and your files stay as they are."
            : "Pick the folders you work in. Each gets a lane on the board, and its tasks show up there."
          : sail
            ? "Type the addresses of their repositories. Each task gets a copy of its own, on a computer that has the repository."
            : "Type the addresses of the repositories you work in. Each gets a lane on the board, and its tasks show up there."
      }
      done={some && picked.length === 0 && failed.length === 0}
      primary={{
        label: addLabel(picked.map((p) => p.name)),
        disabled: picked.length === 0,
        busy,
        onClick: () => void add(),
      }}
    >
      {failed.length > 0 ? (
        <Callout tone="error">
          <ul role="alert" className="space-y-1">
            {failed.map(({ name, reason }) => (
              <li key={name} className="break-words">
                <strong className="font-semibold">{name} wasn&apos;t added.</strong> {asSentence(reason)}
              </li>
            ))}
          </ul>
        </Callout>
      ) : null}
      {folders ? (
        <FolderTicks picked={picked} onPicked={setPicked} sail={sail} disabled={busy} />
      ) : (
        <RepositoryAddresses onPicked={setPicked} disabled={busy} />
      )}
    </Frame>
  );
}

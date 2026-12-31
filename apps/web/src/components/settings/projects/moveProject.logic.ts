import type {
  BoardList,
  CreateBoardInput,
  ProjectMovePreview,
  ProjectMoveRefusal,
  ProjectMoveTo,
} from "@repo/contracts";
import { moveTargets } from "~/components/boards/movePreview.logic";

/*
 * Moving a project to another board of the server (docs/features/project-moves.md): which boards it can go to, and
 * what stands in the way.
 */

/** "new": a board made for it. */
export type MoveTarget = { kind: "board"; id: string } | { kind: "new" };

/** Only whoever may make and change boards moves projects between them. */
export const canMoveProject = (list: Pick<BoardList, "canManage"> | undefined, isGeneral: boolean): boolean =>
  !!list?.canManage && !isGeneral;

/** The first board to offer: `chosen` when it can take the project, else another board when there is one, else a new one. */
export const firstTarget = (list: Pick<BoardList, "boards" | "current">, chosen?: string): MoveTarget => {
  const targets = moveTargets(list);
  const board = targets.find((b) => b.id === chosen) ?? targets[0];
  return board ? { kind: "board", id: board.id } : { kind: "new" };
};

/** What the preview asks the server: null for a new board. */
export const previewBoard = (target: MoveTarget): string | null => (target.kind === "board" ? target.id : null);

export const moveTo = (target: MoveTarget, newBoard: CreateBoardInput): ProjectMoveTo =>
  target.kind === "board" ? { board: target.id } : { newBoard: { name: newBoard.name.trim(), color: newBoard.color } };

/**
 * The refusals to show. The one about a project there that is this one is asked as a question instead, unless the
 * owner already answered it.
 */
export const shownRefusals = (preview: ProjectMovePreview, into: string | null): ProjectMoveRefusal[] =>
  preview.refusals.filter((refusal) => refusal.kind !== "into" || into !== null || !preview.existing);

/** A project there the tasks can only go into is chosen for the owner, who is told so. */
export const requiredInto = (preview: ProjectMovePreview | undefined): string | null =>
  preview?.existing?.required ? preview.existing.id : null;

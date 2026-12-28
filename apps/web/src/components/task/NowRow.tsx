import type { ComponentProps, ReactNode } from "react";

import { OneRow } from "~/components/shared/OneRow";

/** A row of the Now card: OneRow with a title of its own, and room for the one thing to do about it. */
export function NowRow({
  actions,
  about,
  name,
  ...row
}: Omit<ComponentProps<typeof OneRow>, "end"> & { actions?: ReactNode; about?: ReactNode }) {
  return (
    <OneRow
      strong
      {...row}
      name={
        about ? (
          <>
            <span className="pe-1">{name}</span>{" "}
            <span className="text-xs font-normal whitespace-nowrap text-muted-foreground">{about}</span>
          </>
        ) : (
          name
        )
      }
      className="px-3 py-1 sm:px-4"
      end={actions}
    />
  );
}

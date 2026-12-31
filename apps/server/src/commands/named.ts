import { AppError } from "../errors.ts";

/**
 * The one of `all` a person named, by its id or, in any case, its name. `list` is the command that has them. Refused when
 * there is none, and when several have the name: a guess could end the wrong one. `secret`: whoever asks needs a yes to
 * list them, so a refusal says nothing of what there is.
 */
export function oneNamed<T extends { id: string; name: string }>(
  all: readonly T[],
  named: string,
  { what, many, list, secret = false }: { what: string; many: string; list: string; secret?: boolean },
): T {
  const wanted = named.trim();
  const byId = all.find((one) => one.id === wanted);
  if (byId) return byId;
  const found = all.filter((one) => one.name.toLowerCase() === wanted.toLowerCase());
  if (found.length > 1) {
    throw new AppError(
      "VALIDATION",
      secret
        ? `More than one of the ${many} is called ${named}. Pass the id of one, which \`${list}\` shows after a yes`
        : `${found.length} ${many} are called ${named}. Pass the id of one: ${found.map((one) => one.id).join(", ")}`,
    );
  }
  if (found[0]) return found[0];
  if (secret) throw new AppError("NOT_FOUND", `There is no ${what} ${named}. \`${list}\` shows them, after a yes`);
  const known = all.slice(0, 20).map((one) => one.name);
  const more = all.length - known.length;
  throw new AppError(
    "NOT_FOUND",
    `There is no ${what} ${named}. ${known.length === 0 ? "There are none" : `There ${all.length === 1 ? "is" : "are"}: ${known.join(", ")}${more > 0 ? ` and ${more} more` : ""}`}. \`${list}\` shows them`,
  );
}

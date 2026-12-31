/** Why a file or folder on this computer couldn't be used, in words. */
export const reasonOf = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") return "there is no such file or folder";
  if (code === "EISDIR") return "it is a folder";
  if (code === "EEXIST") return "there is a file of that name already";
  return error instanceof Error ? error.message : String(error);
};

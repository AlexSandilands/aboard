// What the project step finds on the made-up computer, and the lanes the board has.
export const FOLDERS = [
  { name: "storefront", repository: "github.com/acme/storefront" },
  { name: "billing-api", repository: "github.com/acme/billing-api" },
  { name: "trail-map", repository: "github.com/acme/trail-map" },
  { name: "recipes", repository: null },
];

export const repositoryOf = (project: string) => FOLDERS.find(({ name }) => name === project)?.repository ?? null;

/** Every board has General, for work that isn't code. */
export const lanesOf = (projects: string[]) => ["General", ...projects];

import { greeting } from "./greeting";

export const greet = (): string => greeting();
/** Read once, as it loads. */
export const hasWindow = typeof window !== "undefined";

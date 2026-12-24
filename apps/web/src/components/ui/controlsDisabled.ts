import { createContext } from "react";

/**
 * Whether the controls here are switched off as a group. A disabled `<fieldset>` does that for buttons and fields, but a
 * Base UI switch is a `<span>`, which it leaves working: the switch reads this instead.
 */
export const ControlsDisabledContext = createContext(false);

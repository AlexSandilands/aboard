import { describePushGuard } from "../test/pushGuardCases.ts";

// The config-hook mode is in pushGuard.config.test.ts, so a second worker runs it alongside this one.
describePushGuard("folder");

import { describePushGuard } from "../test/pushGuardCases.ts";

// The folder-hook mode is in pushGuard.test.ts, so a second worker runs it alongside this one.
describePushGuard("config");

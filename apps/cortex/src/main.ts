import { brandEnv } from "@repo/contracts";
import { runServer } from "@repo/server/run";

// The role is this package's whole job, so one left in the environment doesn't change it.
await runServer({ ...process.env, [brandEnv("ROLE")]: "cortex" });

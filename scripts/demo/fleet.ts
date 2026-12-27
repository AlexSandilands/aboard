/** The machines the map scenes show. All made up: the sandbox has one machine, this computer, which must not be seen. */
import type { FleetResponse, Machine } from "../../packages/contracts/src/index.ts";

/** One made-up machine: its name, what it is, and what it is doing. */
export interface Sketch {
  name: string;
  kind: Machine["kind"];
  os: { id: string; name: string };
  /** Agents at work; null for a machine that is offline. */
  running: number | null;
  note?: string;
}

const MACOS = { id: "macos", name: "macOS 27" };
const UBUNTU = { id: "ubuntu", name: "Ubuntu 26.04" };
const DEBIAN = { id: "debian", name: "Debian 13" };
const FEDORA = { id: "fedora", name: "Fedora 45" };

/** A handful, small enough for the map to show each as a card. */
export const FEW: readonly Sketch[] = [
  { name: "MacBook", kind: "laptop", os: MACOS, running: 1 },
  { name: "Workstation", kind: "desktop", os: FEDORA, running: 3 },
  { name: "Home server", kind: "server", os: DEBIAN, running: 2 },
  { name: "Cloud VM", kind: "server", os: UBUNTU, running: 2 },
];

const CITIES = "oslo lima kyoto porto quito turin bergen lagos perth osaka malmo dakar cusco hobart tunis galway"
  .split(" ")
  .map((city) => city[0]!.toUpperCase() + city.slice(1));

/** The same numbers every time, so a take can be made again. */
const share = (i: number, salt: number) => {
  const v = Math.sin(i * 91.7 + salt * 47.3) * 9631.71;
  return v - Math.floor(v);
};

/** The handful, then machines by city and number until there are `count`. A few have a GPU, for the search. */
export function many(count: number): Sketch[] {
  const rest = Array.from({ length: count - FEW.length }, (_, i): Sketch => {
    const city = CITIES[i % CITIES.length]!;
    const gpu = i % 33 === 12;
    const kind = gpu || share(i, 1) < 0.62 ? "server" : share(i, 2) < 0.5 ? "desktop" : "laptop";
    return {
      name: `${city}${gpu ? " GPU" : ""} ${String(Math.floor(i / CITIES.length) + 1).padStart(2, "0")}`,
      kind,
      os: kind === "server" ? UBUNTU : kind === "desktop" ? FEDORA : MACOS,
      running: !gpu && share(i, 3) < 0.05 ? null : gpu || share(i, 4) < 0.62 ? 1 + Math.floor(share(i, 5) * 3) : 0,
    };
  });
  return [...FEW, ...rest];
}

/** What the server would answer with those machines, laid over what it really did (`real`), for everything they share. */
export function fleetOf(sketches: readonly Sketch[], real: FleetResponse): FleetResponse {
  const base = real.machines[0];
  if (!base) throw new Error("the sandbox has no machine to model the made-up ones on");
  return {
    ...real,
    cortexOn: "cloud",
    providersInUse: ["claude-code", "codex"],
    // The real one is this computer's own on its network.
    joinAddress: { ...real.joinAddress, url: "https://cortex.example.com", listens: true, fixed: true },
    machines: sketches.map(({ name, kind, os, running, note }, i): Machine => {
      const up = running !== null;
      return {
        ...base,
        id: `demo-${i}`,
        instanceId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        name,
        prefix: name[0]!,
        kind,
        os: { ...os, packageManager: null },
        platform: os === MACOS ? "darwin-arm64" : "linux-x64",
        connection: up ? "connected" : "unreachable",
        error: up ? null : "Not connected",
        runsInFlight: running ?? 0,
        agentsAtWork: running ?? 0,
        // Nothing known to be missing: only what each is doing shows.
        readiness: [],
        logins: (["claude", "codex", "gh"] as const).map((login) => ({
          name: login,
          state: "ok" as const,
          detail: null,
        })),
        t3: null,
        projectsSetUp: null,
        note: note ?? null,
        replaces: null,
        thisComputer: false,
        updatesWithApp: false,
      };
    }),
  };
}

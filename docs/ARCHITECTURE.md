# Architecture and test record

## Runtime

core/actions.ts defines every action once: its name, input schema and handler. mcp/server.ts registers each entry as an MCP tool. api/routes.ts maps the same entries to REST routes, and api/openapi.ts describes those routes. mcp/http.ts serves MCP and REST on one port behind the same Host, Origin and bearer checks. Named bots share a process, with one action queue per driver. Gameplay has no console adapter, operator command tool or RCON connection. Only tests/fixture.ts and tests/rcon.ts use administrative interfaces to prepare the local test world.

Java uses Mineflayer, waits for terrain and uses pathfinder goals. Bedrock decodes palettes and layered sections, indexes signed runtime IDs in prismarine-world columns and applies packet deltas. A 20 Hz input loop simulates player movement. A* uses the decoded terrain. Digging and placement wait for block updates. Item-stack requests correlate replies by ID. TakeItemActor can arrive without a slot update. The client predicts a merged stack and reconciles later inventory updates. Split stacks, custom items and new stack IDs can still diverge.

The renderer uses the same loaded voxels as navigation. Views are schematic PNGs. The Agent bridge can draw only what its inspections and events have revealed.

## Remote verification on December 22, 2026, Toronto time

InstaBox ran Node 22, Paper 1.21.11 build 133 and BDS 1.26.61.1 using protocol data 1.26.60. Both servers used offline survival. The recorded passing run had 16 checks per edition. The first 16 lines of survival-results.txt are Java and the next 16 are Bedrock. Each spawn check combines connection and observation. A separate nighttime run confirmed Java bed use and Bedrock bed placement and sleep. The Bedrock sleep check matched server bed metadata.

Earlier runs exposed intermittent pickup, placement, navigation and crafting failures. Fixture position, entity collisions, delayed inventory updates and the available path matter. The passing run is a point-in-time result. All 16 checks were not repeated after subsequent bed handling, movement tolerance and cleanup edits.

The final frozen install and strict typecheck passed. Stdio passed 11 checks including named Java and Bedrock players, simultaneous scans in one snippet and first-person PNGs. HTTP passed 12 including movement, error handling and timeouts. Two small scans took 2 ms inside one observed snippet, excluding network setup. This is not a human-speed benchmark.

Education direct mode passed 15 checks on standard BDS with the 1.26.60 override. Four Education tests covered installed version mappings and NPC parsing, simulated OAuth and refresh, local and simulated join resolution, and real WebSocket framing with a synthetic peer. No licensed classroom, official Education client, education-specific dedicated server, live cloud resolver or Entra account was used. The bridge and online player path remain experimental.

Additional gaps include public online servers, RakNet, server-specific anti-cheat, respawn, dimension transitions, complex terrain movement, extended sessions, full recipe coverage, and complete end-to-end validation of the compound helpers. The input loop runs at game speed. Batching removes agent round trips.

## Reproduction

Use a disposable sandbox. Supply an offline Paper instance on loopback port 25566 and BDS on 19132. The full fixture harness expects the Java properties file at /data/servers/java/server.properties and the BDS input pipe at /tmp/bds.in. It modifies terrain, gives supplies, sets weather and time, spawns a cow and applies hunger. The night fixture also changes difficulty. Use fresh disposable worlds.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test:education
MC_FIXTURE=1 MC_SMELT=1 pnpm test:java
MC_FIXTURE=1 MC_SMELT=1 pnpm test:bedrock
MC_FIXTURE=1 MC_BED=1 pnpm test:java
MC_FIXTURE=1 MC_BED=1 pnpm test:bedrock
MC_FIXTURE=1 MC_VERSION=1.26.60 pnpm test:education:direct
pnpm test:stdio
MC_FIXTURE=1 pnpm test:http
pnpm test:rest
pnpm test:rest:live
```

Without MC_FIXTURE the survival scripts run only the spawn, scan, top-down PNG and walking checks. The tests are for isolated loopback servers. Keep credentials, login helpers, logs and local worlds out of published archives.

# mcagents

Headless Minecraft players for AI agents, over MCP and a REST API. One process joins servers as real players on Java, Bedrock and Education, and lets an agent see, move, dig, build, craft and fight.

- **MCP**: 22 tools over stdio or Streamable HTTP.
- **REST**: the same 22 actions under `/v1`, described by a generated OpenAPI 3.1 document.
- **One schema**: tools, routes and docs all come from [core/actions.ts](core/actions.ts).
- **Code mode**: run one JavaScript snippet against live players instead of many calls.

This is experimental software. Read [the test record and known gaps](docs/ARCHITECTURE.md).

## Install

Requires Node 22 and pnpm.

```sh
git clone https://github.com/mitshani/mcagents.git
cd mcagents
pnpm install --frozen-lockfile
```

## MCP

For a client that starts the server itself (stdio):

```json
{
  "mcpServers": {
    "minecraft": {
      "command": "pnpm",
      "args": ["--silent", "--dir", "/path/to/mcagents", "mcp"]
    }
  }
}
```

For Streamable HTTP, run `pnpm mcp:http` and point the client at `http://127.0.0.1:3922/mcp`.

Tools are named `mc_<action>`. Start with `mc_connect`, then `mc_observe`.

## REST

```sh
export MC_HTTP_TOKEN=$(openssl rand -hex 32)
pnpm mcp:http
```

In another shell with the same token:

```sh
api=http://127.0.0.1:3922
auth="Authorization: Bearer $MC_HTTP_TOKEN"
json="Content-Type: application/json"

# Join an offline-mode server on this machine
curl -H "$auth" -H "$json" $api/v1/bots/connect \
  -d '{"edition":"java","botId":"builder","port":25565,"username":"Builder"}'

# Look, move, dig
curl -H "$auth" $api/v1/bots/builder
curl -H "$auth" -H "$json" $api/v1/bots/builder/move_to -d '{"x":10,"y":64,"z":5}'
curl -H "$auth" -H "$json" $api/v1/bots/builder/dig -d '{"x":11,"y":63,"z":5}'

# Save a PNG
curl -H "$auth" "$api/v1/bots/builder/screenshot?mode=isometric" -o view.png

# Leave
curl -H "$auth" -X DELETE $api/v1/bots/builder
```

| Route | Purpose |
| --- | --- |
| `GET /v1/capabilities` | What each edition supports |
| `GET /v1/bots` | List players |
| `POST /v1/bots/connect` | Join a server |
| `GET /v1/bots/{botId}` | Observe: position, health, inventory, entities |
| `DELETE /v1/bots/{botId}` | Leave |
| `GET /v1/bots/{botId}/screenshot` | PNG, or JSON with `Accept: application/json` |
| `POST /v1/bots/{botId}/{action}` | Run an action as that player |
| `POST /v1/actions/{action}` | Run any action, with `botId` in the body |
| `GET /openapi.json` | OpenAPI 3.1 document |
| `GET /schema` | JSON Schema for each action |
| `GET /health` | Liveness and version |

Per-player actions: `disconnect`, `observe`, `chat`, `move_to`, `look_at`, `dig`, `place`, `use`, `attack`, `craft`, `equip`, `drop`, `eat`, `sleep`, `respawn`, `scan`, `screenshot`, `container_transfer`, `code`.

Errors are `{"ok":false,"error":"..."}`. A 400 for invalid input also lists `issues`. A 422 means the request was valid but the player could not do it.

## Code mode

`mc_code`, or `POST /v1/bots/{botId}/code`, takes an async function body:

```js
const miner = mc.bot('miner')
const builder = mc.bot('builder')
return Promise.all([
  mc.skills.resources(miner, ['iron_ore', 'coal_ore'], 12),
  mc.skills.threats(builder)
])
```

`bot` is the player named by `botId`. Helpers in `mc.skills` include gather, mineVein, build, craftTree, combat, flee, smelt, eatBest and containerTransfer. Pass a driver as the first argument. See [core/skills.ts](core/skills.ts) for signatures and limits.

## Editions

| Edition | Status | Tested against |
| --- | --- | --- |
| Java | Survival actions work | Paper 1.21.11, offline mode |
| Bedrock | Survival actions work | Bedrock Dedicated Server 1.26.61.1 with client version 1.26.60, NetherNet, offline mode |
| Education, `direct` | Shares the Bedrock player | The same Bedrock server, not a classroom |
| Education, `websocket` | Drives the in-game Agent, with limited inventory and terrain | A synthetic peer only |
| Education, `join_code` | Experimental | Simulated services only |

Not tested: Microsoft sign-in, public online servers, RakNet and server-side anti-cheat. Only join servers that allow automation.

`offline` defaults to `true`. Set it to `false` to sign in with Microsoft. For Bedrock, set `version` if the server is not on the default protocol.

For the Education Agent bridge, connect with `educationMode: "websocket"` and `wsPort: 19131`, then run `/connect ws://127.0.0.1:19131` in a world you control while the listener waits. See the comments in [education/](education) for the `join_code` environment variables.

## Security

**Anyone who can call this server can run code on your machine.** `code` uses a JavaScript VM for convenience, not as a sandbox. Run it under a separate OS account and keep it on loopback.

- `MC_HTTP_TOKEN` requires a bearer token on `/mcp` and `/v1`. It is mandatory for a non-loopback bind, and a good idea on loopback too.
- `/health`, `/openapi.json` and `/schema` need no token. They contain no player data.
- Host and Origin headers are checked on everything except `/health`, to stop DNS rebinding.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MC_HTTP_HOST` | `127.0.0.1` | Bind address |
| `MC_HTTP_PORT` | `3922` | Port |
| `MC_HTTP_TOKEN` | none | Bearer token |
| `MC_HTTP_ALLOWED_HOSTS` | loopback names | Comma-separated Host allowlist |
| `MC_HTTP_ALLOWED_ORIGINS` | same as hosts | Comma-separated Origin hostname allowlist |
| `MC_MCP_STRICT` | off | `1` rejects MCP clients older than 2026-07-28 |

## Develop

```sh
pnpm typecheck
pnpm test:rest       # REST contract, no Minecraft needed
pnpm test:education  # Education protocol, no Minecraft needed
```

The `Live servers` workflow starts throwaway Paper and Bedrock servers and plays on them over REST and MCP.

## License

[MIT](LICENSE). Not affiliated with Mojang or Microsoft.

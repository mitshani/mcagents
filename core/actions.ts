/**
 * The single definition of every player action: name, input schema and handler.
 *
 * MCP tools (mcp/server.ts), REST routes and the OpenAPI document (api/) are
 * all derived from this table, so they cannot drift apart. Players are
 * module-level: one process owns them and every client shares them.
 */
import { z } from 'zod'
import { runCode } from '../mcp/code-mode.js'
import { JavaPlayer } from '../editions/java.js'
import { BedrockPlayer } from '../editions/bedrock.js'
import { EducationPlayer } from '../editions/education.js'
import { BotRegistry } from './registry.js'
import { skills } from './skills.js'
import type { BlockPos, Edition, PlayerDriver } from './types.js'

const log = (msg: string) => console.error(`[mcagents] ${msg}`)

/** A failure with an HTTP status. MCP reports only the message. */
export class ActionError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'ActionError'
  }
}

export interface Action<S extends z.ZodObject = z.ZodObject> {
  title: string
  description: string
  /** `bot` actions operate on one connected player and are also routed under /v1/bots/{botId}. */
  scope: 'global' | 'bot'
  input: S
  run(args: z.output<S>): Promise<unknown>
}

/** Checks each handler against its own schema, then erases the schema type for the table. */
const define = <S extends z.ZodObject>(action: Action<S>) => action as unknown as Action

const sessions = new BotRegistry()
const connecting = new Set<string>()

const identity = {
  edition: z.enum(['java', 'bedrock', 'education']).default('java'),
  botId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,48}$/)
    .optional(),
}
const xyz = { x: z.number(), y: z.number(), z: z.number() }
const optionalXyz = { x: z.number().optional(), y: z.number().optional(), z: z.number().optional() }

function session(args: { edition?: Edition; botId?: string }) {
  const found = sessions.find(args.edition, args.botId)
  if (found) return found
  const who = args.botId ? `no bot session "${args.botId}"` : `no ${args.edition ?? 'java'} session`
  throw new ActionError(404, `${who}; connect first`)
}
const driver = (args: { edition?: Edition; botId?: string }) => session(args).driver
const at = ({ x, y, z }: BlockPos): BlockPos => ({ x, y, z })

function optionalAt({ x, y, z }: Partial<BlockPos>): BlockPos | undefined {
  if (x !== undefined && y !== undefined && z !== undefined) return { x, y, z }
  if (x === undefined && y === undefined && z === undefined) return undefined
  throw new ActionError(400, 'x, y and z must be given together')
}

export const actions = {
  capabilities: define({
    title: 'Minecraft capability matrix',
    description:
      'What the agent can currently do on each edition, including known gaps. Read this before promising an action.',
    scope: 'global',
    input: z.strictObject({}),
    run: async () => ({
      java: { status: 'experimental', driver: 'mineflayer' },
      bedrock: { status: 'experimental', driver: 'bedrock-protocol' },
      education: {
        status: 'experimental',
        modes: ['direct', 'websocket', 'join_code'],
        gaps: ['org login and discovery unverified', 'Agent supports a subset of actions'],
      },
      skills: Object.keys(skills),
      screenshots: ['first_person', 'third_person', 'isometric', 'top_down'],
    }),
  }),

  connect: define({
    title: 'Connect a player',
    description: 'Join a Minecraft server as a real player. edition: java | bedrock | education.',
    scope: 'global',
    input: z.strictObject({
      ...identity,
      host: z.string().default('127.0.0.1'),
      port: z.number().int().min(1).max(65535).optional(),
      username: z.string().min(1).max(128).default('Agent'),
      offline: z.boolean().default(true),
      version: z.string().optional(),
      transport: z.enum(['nethernet', 'raknet']).optional(),
      educationMode: z.enum(['direct', 'websocket', 'join_code']).optional(),
      joinCode: z.string().max(128).optional(),
      wsPort: z.number().int().min(1).max(65535).optional(),
    }),
    run: async (args) => {
      const { edition, host, username } = args
      const botId = args.botId ?? edition
      if (['java', 'bedrock', 'education'].includes(botId) && botId !== edition)
        throw new ActionError(400, 'botId reserved for another edition')
      if (connecting.has(botId) || sessions.byId(botId)) throw new ActionError(409, 'botId already in use')
      const port = args.port ?? (edition === 'java' ? 25565 : 19132)
      let player: PlayerDriver | undefined
      connecting.add(botId)
      try {
        player =
          edition === 'java'
            ? new JavaPlayer(log)
            : edition === 'education'
              ? new EducationPlayer(log)
              : new BedrockPlayer(log)
        await player.connect({ ...args, host, username, port, wsHost: '127.0.0.1', timeoutMs: 40000 })
        sessions.register({ botId, edition, driver: player, host, port, connectedAt: Date.now() })
        return { connected: true, edition, username, botId, host, port }
      } catch (err) {
        await player?.disconnect().catch(() => {})
        throw new ActionError(502, err instanceof Error ? err.message : String(err))
      } finally {
        connecting.delete(botId)
      }
    },
  }),

  disconnect: define({
    title: 'Disconnect',
    description: 'Leave the server and release the botId.',
    scope: 'bot',
    input: z.strictObject({ ...identity }),
    run: async (args) => {
      const s = session(args)
      await s.driver.disconnect()
      sessions.remove(s.edition, s.botId)
      return { disconnected: true, edition: s.edition, botId: s.botId }
    },
  }),

  status: define({
    title: 'Status',
    description: 'List the players that currently have a session.',
    scope: 'global',
    input: z.strictObject({}),
    run: async () =>
      sessions.list().map(({ botId, edition, driver }) => ({
        botId,
        edition,
        connected: driver.isConnected(),
        username: driver.username,
      })),
  }),

  observe: define({
    title: 'Observe the world',
    description: 'Your full player state: position, rotation, health, inventory, nearby players/entities, time, weather.',
    scope: 'bot',
    input: z.strictObject({ ...identity }),
    run: (args) => driver(args).observe(),
  }),

  chat: define({
    title: 'Chat',
    description: 'Send a chat message (visible to players). Commands are rejected.',
    scope: 'bot',
    input: z.strictObject({
      ...identity,
      message: z
        .string()
        .min(1)
        .max(256)
        .regex(/^(?!\s*\/)[^\r\n]+$/),
    }),
    run: (args) => driver(args).chat(args.message),
  }),

  move_to: define({
    title: 'Move to coordinates',
    description: 'Walk/pathfind to a position. Java uses mineflayer-pathfinder; Bedrock walks with PlayerAuthInput.',
    scope: 'bot',
    input: z.strictObject({
      ...identity,
      ...xyz,
      dig: z.boolean().default(true),
      place: z.boolean().default(false),
      sprint: z.boolean().default(true),
      range: z.number().min(0).max(16).optional(),
      timeoutMs: z.number().int().positive().max(120000).default(30000),
    }),
    run: (args) => driver(args).moveTo(at(args), args),
  }),

  look_at: define({
    title: 'Look at a position',
    description: 'Aim the camera at coordinates.',
    scope: 'bot',
    input: z.strictObject({ ...identity, ...xyz }),
    run: (args) => driver(args).lookAt(at(args)),
  }),

  dig: define({
    title: 'Break a block',
    description: 'Break the block at integer coordinates.',
    scope: 'bot',
    input: z.strictObject({ ...identity, ...xyz }),
    run: (args) => driver(args).dig(at(args)),
  }),

  place: define({
    title: 'Place a block',
    description: 'Place a block you are carrying at coordinates.',
    scope: 'bot',
    input: z.strictObject({ ...identity, block: z.string(), ...xyz }),
    run: (args) => driver(args).place(args.block, at(args)),
  }),

  use: define({
    title: 'Use item / interact',
    description: 'Right-click with the held item, or activate the block at coordinates.',
    scope: 'bot',
    input: z.strictObject({ ...identity, ...optionalXyz }),
    run: async (args) => {
      const position = optionalAt(args)
      return position ? driver(args).useOn(position) : driver(args).use()
    },
  }),

  attack: define({
    title: 'Attack an entity',
    description: 'Hit the entity with the given id (from observe).',
    scope: 'bot',
    input: z.strictObject({ ...identity, entityId: z.union([z.string(), z.number()]) }),
    run: (args) => driver(args).attack(args.entityId),
  }),

  craft: define({
    title: 'Craft an item',
    description: 'Craft count of an item. Uses inventory and nearby crafting tables.',
    scope: 'bot',
    input: z.strictObject({ ...identity, item: z.string(), count: z.number().int().positive().max(64).default(1) }),
    run: (args) => driver(args).craft(args.item, args.count),
  }),

  equip: define({
    title: 'Equip an item',
    description: 'Hold an item from the inventory.',
    scope: 'bot',
    input: z.strictObject({ ...identity, item: z.string() }),
    run: (args) => driver(args).equip(args.item),
  }),

  drop: define({
    title: 'Drop an item',
    description: 'Drop count of an item.',
    scope: 'bot',
    input: z.strictObject({ ...identity, item: z.string(), count: z.number().int().positive().max(64).default(1) }),
    run: (args) => driver(args).drop(args.item, args.count),
  }),

  eat: define({
    title: 'Eat',
    description: 'Eat the best food in the inventory.',
    scope: 'bot',
    input: z.strictObject({ ...identity }),
    run: (args) => driver(args).eat(),
  }),

  sleep: define({
    title: 'Sleep',
    description: 'Use a bed nearby (or at coordinates).',
    scope: 'bot',
    input: z.strictObject({ ...identity, ...optionalXyz }),
    run: async (args) => driver(args).sleep(optionalAt(args)),
  }),

  respawn: define({
    title: 'Respawn',
    description: 'Respawn after death.',
    scope: 'bot',
    input: z.strictObject({ ...identity }),
    run: (args) => driver(args).respawn(),
  }),

  scan: define({
    title: 'Scan nearby blocks',
    description: 'List blocks within radius, optional name filter (e.g. ["iron_ore","crafting_table"]).',
    scope: 'bot',
    input: z.strictObject({
      ...identity,
      radius: z.number().int().min(1).max(32).default(8),
      filter: z.array(z.string()).optional(),
    }),
    run: (args) => driver(args).scan(args.radius, args.filter),
  }),

  screenshot: define({
    title: 'Screenshot',
    description: 'Render a PNG from loaded terrain.',
    scope: 'bot',
    input: z.strictObject({
      ...identity,
      mode: z.enum(['first_person', 'third_person', 'top_down', 'isometric']).optional(),
      // The limits of render/screenshot.ts, which clamps anything outside them.
      width: z.number().int().min(160).max(960).default(480),
      height: z.number().int().min(120).max(540).default(270),
    }),
    run: (args) => driver(args).screenshot(args),
  }),

  container_transfer: define({
    title: 'Move items in or out of a container',
    description: 'Deposit or withdraw an item at a container.',
    scope: 'bot',
    input: z.strictObject({
      ...identity,
      position: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() }),
      direction: z.enum(['deposit', 'withdraw']),
      item: z.string().min(1),
      count: z.number().int().positive().max(64).default(1),
    }),
    run: async (args) => {
      const d = driver(args)
      if (!d.containerTransfer) throw new ActionError(422, 'container transfer unavailable')
      return d.containerTransfer(args)
    },
  }),

  code: define({
    title: 'Code Mode (run JavaScript against the players)',
    description:
      'Run one async JavaScript snippet against the live players instead of many calls. Globals: mc.java, mc.bedrock, mc.education, mc.bot(id), mc.skills (pass driver first), bot (the player named by botId), sleep(ms), fetch. Return a value to get it back as JSON. Example: const p = await mc.java.observe(); await mc.java.moveTo({x: p.position.x+5, y: p.position.y, z: p.position.z}); return await mc.java.observe()',
    scope: 'bot',
    input: z.strictObject({
      botId: identity.botId.describe('Optional player to expose as the `bot` global.'),
      code: z.string().describe('Async function body. Use `return` for the result.'),
      timeoutMs: z.number().int().min(100).max(60000).default(15000),
    }),
    run: async (args) =>
      runCode(
        args.code,
        {
          drivers: {
            java: sessions.find('java')?.driver,
            bedrock: sessions.find('bedrock')?.driver,
            education: sessions.find('education')?.driver,
          },
          bot: (botId) => driver({ botId }),
          current: args.botId ? driver(args) : undefined,
        },
        args.timeoutMs,
      ),
  }),
}

export type ActionName = keyof typeof actions
export const actionNames = Object.keys(actions) as ActionName[]

/** Player actions report expected failures as `{ ok: false }` instead of throwing. */
export function isFailure(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'ok' in value && value.ok === false
}

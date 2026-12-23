/** The REST route table. The router (rest.ts) and the OpenAPI document (openapi.ts) both read it. */
import { z } from 'zod'
import { actionNames, actions, type ActionName } from '../core/actions.js'

export type JsonSchema = Record<string, unknown> & { properties?: Record<string, JsonSchema>; required?: string[] }

export interface Route {
  method: 'GET' | 'POST' | 'DELETE'
  /** OpenAPI path template. The only parameter used is {botId}. */
  path: string
  action: ActionName
  operationId: string
  status: number
  pattern: RegExp
  /** What the caller sends in the body (POST) or query string (GET, DELETE). */
  input: z.ZodObject
  schema: JsonSchema
}

export function jsonSchema(input: z.ZodObject): JsonSchema {
  const { $schema: _, ...schema } = z.toJSONSchema(input, { io: 'input' })
  return schema as JsonSchema
}

function route(method: Route['method'], path: string, action: ActionName, operationId: string, status = 200): Route {
  const { input: full } = actions[action]
  let input = full
  if (path.includes('{botId}')) {
    // The path names the player, so the body must not name one as well.
    const mask = Object.fromEntries(['botId', 'edition'].filter((key) => key in full.shape).map((key) => [key, true]))
    input = full.omit(mask as Record<string, true>)
  }
  const pattern = new RegExp(`^${path.replace('{botId}', '(?<botId>[a-zA-Z0-9_-]{1,48})')}$`)
  return { method, path, action, operationId, status, pattern, input, schema: jsonSchema(input) }
}

export const routes: Route[] = [
  route('GET', '/v1/capabilities', 'capabilities', 'getCapabilities'),
  route('GET', '/v1/bots', 'status', 'listBots'),
  route('POST', '/v1/bots/connect', 'connect', 'connectBot', 201),
  route('GET', '/v1/bots/{botId}', 'observe', 'getBot'),
  route('DELETE', '/v1/bots/{botId}', 'disconnect', 'deleteBot'),
  route('GET', '/v1/bots/{botId}/screenshot', 'screenshot', 'getBotScreenshot'),
  ...actionNames
    .filter((name) => actions[name].scope === 'bot')
    .map((name) => route('POST', `/v1/bots/{botId}/${name}`, name, `bot_${name}`)),
  ...actionNames.map((name) => route('POST', `/v1/actions/${name}`, name, `action_${name}`)),
]

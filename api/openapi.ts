import { actionNames, actions } from '../core/actions.js'
import pkg from '../package.json' with { type: 'json' }
import { jsonSchema, routes, type Route } from './routes.js'

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const json = (schema: unknown) => ({ 'application/json': { schema } })
const error = (description: string) => ({ description, content: json(ref('Error')) })

function success({ method, action }: Route) {
  if (action === 'screenshot') {
    const image = { 'image/png': { schema: { type: 'string', contentMediaType: 'image/png' } } }
    return {
      description: 'The rendered view',
      content: method === 'GET' ? { ...image, ...json(ref('Screenshot')) } : json(ref('Screenshot')),
    }
  }
  const list = action === 'status' || action === 'scan'
  return { description: 'Success', content: json({ type: list ? 'array' : 'object', ...(list && { items: { type: 'object' } }) }) }
}

function operation(route: Route) {
  const { title, description } = actions[route.action]
  const { properties = {}, required = [] } = route.schema
  const parameters: unknown[] = []
  if (route.path.includes('{botId}'))
    parameters.push({
      name: 'botId',
      in: 'path',
      required: true,
      schema: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,48}$' },
    })
  if (route.method !== 'POST')
    for (const [name, schema] of Object.entries(properties))
      parameters.push({ name, in: 'query', required: required.includes(name), schema })
  return {
    operationId: route.operationId,
    tags: [route.path.startsWith('/v1/actions/') ? 'actions' : 'bots'],
    summary: title,
    description,
    ...(parameters.length && { parameters }),
    ...(route.method === 'POST' && { requestBody: { required: required.length > 0, content: json(route.schema) } }),
    responses: {
      [route.status]: success(route),
      400: error('Invalid input'),
      401: error('Missing or wrong bearer token'),
      403: error('Host or Origin not allowed'),
      ...(actions[route.action].scope === 'bot' && { 404: error('No such player') }),
      ...(route.action === 'connect' && {
        409: error('botId already in use'),
        502: error('The Minecraft server could not be joined'),
      }),
      422: error('The action was attempted and failed'),
    },
  }
}

function build() {
  const paths: Record<string, Record<string, unknown>> = {}
  for (const route of routes) (paths[route.path] ??= {})[route.method.toLowerCase()] = operation(route)
  return {
    openapi: '3.1.0',
    info: {
      title: 'mcagents',
      version: pkg.version,
      description: 'Drive Minecraft Java, Bedrock and Education players over HTTP. The same actions are MCP tools at /mcp.',
      license: { name: 'MIT', identifier: 'MIT' },
    },
    servers: [{ url: '/' }],
    // The empty alternative covers loopback servers started without MC_HTTP_TOKEN.
    security: [{ bearerAuth: [] }, {}],
    tags: [
      { name: 'bots', description: 'Players as resources' },
      { name: 'actions', description: 'Every action by name, with the same input as its MCP tool' },
    ],
    paths,
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      schemas: {
        Error: {
          type: 'object',
          required: ['ok', 'error'],
          properties: {
            ok: { const: false },
            error: { type: 'string' },
            issues: {
              type: 'array',
              items: {
                type: 'object',
                required: ['path', 'message'],
                properties: { path: { type: 'string' }, message: { type: 'string' } },
              },
            },
          },
        },
        Screenshot: {
          type: 'object',
          required: ['mime', 'base64', 'width', 'height', 'mode'],
          properties: {
            path: { type: 'string', description: 'File written on the server' },
            mime: { const: 'image/png' },
            base64: { type: 'string', contentEncoding: 'base64', contentMediaType: 'image/png' },
            width: { type: 'integer' },
            height: { type: 'integer' },
            mode: { type: 'string' },
            ms: { type: 'number' },
          },
        },
      },
    },
  }
}

export const openapi = build()

/** Input JSON Schema (2020-12) per action, keyed by action name. */
export const actionSchemas = Object.fromEntries(
  actionNames.map((name) => {
    const { title, description, scope, input } = actions[name]
    return [name, { title, description, scope, tool: `mc_${name}`, input: jsonSchema(input) }]
  }),
)

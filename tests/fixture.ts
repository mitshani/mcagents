import { appendFile, readFile } from 'node:fs/promises'
import type { Observation } from '../core/types.js'
import { Rcon } from './rcon.js'

// Opt-in setup on the disposable loopback servers only. No fixture access after setup.
export async function fixture(me: Observation) {
  if (!/^[A-Za-z0-9_]{1,16}$/.test(me.username)) throw new Error('invalid fixture name')
  const java = me.edition === 'java'
  const { x, y, z } = me.position
  const X = Math.floor(x),
    Y = Math.floor(y),
    Z = Math.floor(z)
  const commands = [
    process.env.MC_BED === '1' ? 'time set midnight' : 'time set day',
    ...(process.env.MC_BED === '1' ? ['difficulty peaceful'] : []),
    'weather clear',
    ...['dirt 12', 'stick 5', 'coal 2', 'cobblestone 3', 'oak_log 8', 'cooked_beef 4'].map(
      (item) => 'give ' + me.username + ' ' + item,
    ),
    'effect ' + (java ? 'give ' : '') + me.username + ' hunger 10 180 true',
    'fill ' + [X + 1, Y - 1, Z - 2, X + 7, Y - 1, Z + 2].join(' ') + ' dirt',
    'fill ' + [X + 1, Y, Z - 2, X + 7, Y + 2, Z + 2].join(' ') + ' air',
    'setblock ' + [X + 3, Y, Z + 1].join(' ') + ' dirt',
    'setblock ' + [X + 3, Y, Z + 2].join(' ') + ' chest',
    'setblock ' + [X + 2, Y, Z - 2].join(' ') + ' crafting_table',
    'setblock ' + [X + 3, Y, Z - 2].join(' ') + ' furnace',
    ...(process.env.MC_BED === '1'
      ? java
        ? [
            'setblock ' + [X + 5, Y, Z + 1].join(' ') + ' red_bed[facing=south,part=foot]',
            'setblock ' + [X + 5, Y, Z + 2].join(' ') + ' red_bed[facing=south,part=head]',
          ]
        : ['give ' + me.username + ' bed 1']
      : []),
    'summon cow ' + [X + 4, Y, Z - 1].join(' '),
  ]
  if (java) {
    const data = await readFile('/data/servers/java/server.properties', 'utf8')
    const rcon = new Rcon(
      '127.0.0.1',
      Number(data.match(/^rcon.port=(.+)$/m)?.[1] ?? 25575),
      data.match(/^rcon.password=(.+)$/m)?.[1] ?? '',
    )
    try {
      await rcon.connect()
      for (const c of commands) await rcon.command(c)
    } finally {
      rcon.close()
    }
  } else await appendFile('/tmp/bds.in', commands.join('\n') + '\n')
  return { x: X + 3, y: Y, z: Z + 2 }
}

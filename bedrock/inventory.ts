import type { InventorySlot } from '../core/types.js'

/** Bedrock 1.26 ItemStackRequest legacy_type_id mapping (matches BDS 1.26.61.1). */
export const ISR_LEGACY_TYPE = {
  take: 0,
  place: 1,
  swap: 2,
  drop: 3,
  destroy: 4,
  consume: 5,
  create: 6,
  craft_recipe: 12,
  craft_recipe_auto: 13,
  craft_creative: 14,
  results_deprecated: 19,
} as const

export interface RawBedrockItem {
  network_id: number
  count: number
  metadata: number
  has_stack_id: boolean
  stack_id?: number
  block_runtime_id: number
  extra?: {
    has_nbt: number
    nbt?: unknown
    can_place_on: string[]
    can_destroy: string[]
    blocking_tick?: bigint
  }
}

export interface BedrockRecipeIngredient {
  type: 'valid' | 'invalid'
  descriptor_type?: string
  name?: string
  tag?: string
  metadata?: number
  count: number
}

export interface BedrockRecipe {
  kind: 'shaped' | 'shapeless'
  recipeId: string
  networkId: number
  block: string
  width: number
  height: number
  input: BedrockRecipeIngredient[]
  output: Array<{ network_id: number; count: number; metadata?: number; block_runtime_id?: number }>
}

export const EMPTY_BEDROCK_ITEM: RawBedrockItem = {
  network_id: 0,
  count: 0,
  metadata: 0,
  has_stack_id: false,
  block_runtime_id: 0,
}

/**
 * Tracks Bedrock player inventory, armor, offhand, open container slots,
 * item_registry name mappings, crafting_data recipes, and executes
 * server-authoritative `ItemStackRequest` transactions with ack-driven resolution.
 */
export class BedrockInventory {
  /** Player main inventory (slots 0..35; 0..8 = hotbar, 9..35 = main) */
  readonly slots = new Map<number, RawBedrockItem>()
  readonly armor = new Map<number, RawBedrockItem>()
  offhand: RawBedrockItem | null = null
  /** Currently open container (chest/barrel/furnace) slots */
  readonly containerSlots = new Map<number, RawBedrockItem>()
  openWindowId: number | null = null
  openWindowType: string | null = null
  selectedHotbarSlot = 0

  /** Runtime item ID <-> namespaced name (populated from server's `item_registry`) */
  readonly idToName = new Map<number, string>()
  readonly nameToId = new Map<string, number>()

  /** Crafting recipes indexed by output short name */
  readonly recipesByOutput = new Map<string, BedrockRecipe[]>()
  readonly allRecipes: BedrockRecipe[] = []

  private nextReqId = -1
  private pendingRequests = new Map<
    number,
    {
      resolve: (resp: any) => void
      reject: (err: Error) => void
      timer: NodeJS.Timeout
    }
  >()

  nextRequestId(): number {
    const id = this.nextReqId
    this.nextReqId -= 2 // Bedrock requires odd negative request IDs: -1, -3, -5...
    return id
  }

  loadItemRegistry(itemstates: Array<{ name: string; runtime_id: number }>): void {
    for (const it of itemstates ?? []) {
      const full = it.name.includes(':') ? it.name : `minecraft:${it.name}`
      const short = full.replace(/^minecraft:/, '')
      this.idToName.set(it.runtime_id, short)
      this.nameToId.set(full, it.runtime_id)
      this.nameToId.set(short, it.runtime_id)
    }
  }

  loadCraftingData(packet: { shaped_recipes?: any[]; shapeless_recipes?: any[]; clear_recipes?: boolean }): void {
    if (packet.clear_recipes) {
      this.recipesByOutput.clear()
      this.allRecipes.length = 0
    }
    const addRecipe = (kind: 'shaped' | 'shapeless', raw: any) => {
      if (!raw?.output?.length || !raw?.network_id) return
      const rec: BedrockRecipe = {
        kind,
        recipeId: String(raw.recipe_id ?? ''),
        networkId: Number(raw.network_id),
        block: String(raw.block ?? 'crafting_table'),
        width: kind === 'shaped' ? Number(raw.width ?? 1) : (raw.input?.length ?? 1),
        height: kind === 'shaped' ? Number(raw.height ?? 1) : 1,
        input: (raw.input ?? []) as BedrockRecipeIngredient[],
        output: raw.output,
      }
      this.allRecipes.push(rec)
      const outName = this.idToName.get(rec.output[0]!.network_id)
      if (outName) {
        let list = this.recipesByOutput.get(outName)
        if (!list) {
          list = []
          this.recipesByOutput.set(outName, list)
        }
        list.push(rec)
      }
    }
    for (const r of packet.shaped_recipes ?? []) addRecipe('shaped', r)
    for (const r of packet.shapeless_recipes ?? []) addRecipe('shapeless', r)
  }

  handleInventoryContent(packet: { window_id: string | number; input?: RawBedrockItem[] }): void {
    const wid = String(packet.window_id)
    const items = packet.input ?? []
    if (wid === 'inventory' || wid === '0') {
      this.slots.clear()
      items.forEach((it, i) => {
        if (it?.network_id) this.slots.set(i, it)
      })
    } else if (wid === 'armor' || wid === '120') {
      this.armor.clear()
      items.forEach((it, i) => {
        if (it?.network_id) this.armor.set(i, it)
      })
    } else if (wid === 'offhand' || wid === '119') {
      this.offhand = items[0]?.network_id ? items[0]! : null
    } else if (
      this.openWindowId !== null &&
      (Number(packet.window_id) === this.openWindowId || wid === String(this.openWindowId))
    ) {
      this.containerSlots.clear()
      items.forEach((it, i) => {
        if (it?.network_id) this.containerSlots.set(i, it)
      })
    }
  }

  handleInventorySlot(packet: { window_id: string | number; slot: number; item?: RawBedrockItem }): void {
    const wid = String(packet.window_id)
    const item = packet.item?.network_id ? packet.item : null
    if (wid === 'inventory' || wid === '0') {
      if (item) this.slots.set(packet.slot, item)
      else this.slots.delete(packet.slot)
    } else if (wid === 'armor' || wid === '120') {
      if (item) this.armor.set(packet.slot, item)
      else this.armor.delete(packet.slot)
    } else if (wid === 'offhand' || wid === '119') {
      this.offhand = item
    } else if (
      this.openWindowId !== null &&
      (Number(packet.window_id) === this.openWindowId || wid === String(this.openWindowId))
    ) {
      if (item) this.containerSlots.set(packet.slot, item)
      else this.containerSlots.delete(packet.slot)
    }
  }

  /**
   * Handle server `item_stack_response` packets and apply slot count/stack_id deltas
   * immediately (BDS does not resend `inventory_slot` after an accepted `ItemStackRequest`).
   */
  handleItemStackResponse(packet: { responses?: any[] }): void {
    for (const resp of packet.responses ?? []) {
      const reqId = Number(resp.request_id)
      const pending = this.pendingRequests.get(reqId)
      if (pending) {
        clearTimeout(pending.timer)
        this.pendingRequests.delete(reqId)
        pending.resolve(resp)
      }
    }
  }

  /** Send an `ItemStackRequest` and await its exact `ItemStackResponse` ack. */
  sendRequest(
    client: any,
    actions: any[],
    timeoutMs = 3000,
  ): Promise<{ requestId: number; status: string | number; containers?: any[] }> {
    const requestId = this.nextRequestId()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId)
        reject(new Error(`ItemStackRequest ${requestId} timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      this.pendingRequests.set(requestId, {
        resolve: (resp) => resolve({ requestId, status: resp.status, containers: resp.containers }),
        reject,
        timer,
      })

      client.queue('item_stack_request', {
        requests: [
          {
            request_id: requestId,
            actions,
            custom_names: [],
            cause: 'chat_public',
          },
        ],
      })
    })
  }

  /** Apply an `ItemStackResponse` container update back into local slot state. */
  applyResponseContainers(resp: { containers?: any[] }, newSlotTemplates?: Map<string, Partial<RawBedrockItem>>): void {
    for (const c of resp.containers ?? []) {
      const cid = c.slot_type?.container_id
      for (const s of c.slots ?? []) {
        const slotIdx = Number(s.slot)
        const count = Number(s.count ?? 0)
        const newStackId = s.item_stack_id !== undefined ? Number(s.item_stack_id) : undefined

        if (cid === 'hotbar_and_inventory' || cid === 'hotbar' || cid === 'inventory') {
          if (count <= 0) {
            this.slots.delete(slotIdx)
          } else {
            const existing = this.slots.get(slotIdx)
            const tpl = newSlotTemplates?.get(`${cid}:${slotIdx}`) ?? newSlotTemplates?.get(`inv:${slotIdx}`)
            if (existing) {
              this.slots.set(slotIdx, {
                ...existing,
                count,
                has_stack_id: newStackId !== undefined ? true : existing.has_stack_id,
                stack_id: newStackId ?? existing.stack_id,
              })
            } else if (tpl && tpl.network_id) {
              this.slots.set(slotIdx, {
                network_id: tpl.network_id,
                count,
                metadata: tpl.metadata ?? 0,
                has_stack_id: newStackId !== undefined,
                stack_id: newStackId,
                block_runtime_id: tpl.block_runtime_id ?? 0,
                extra: tpl.extra ?? { has_nbt: 0, can_place_on: [], can_destroy: [] },
              })
            }
          }
        } else if (
          cid === 'container' ||
          cid === 'barrel' ||
          cid === 'furnace_ingredient' ||
          cid === 'furnace_fuel' ||
          cid === 'furnace_output'
        ) {
          if (count <= 0) {
            this.containerSlots.delete(slotIdx)
          } else {
            const existing = this.containerSlots.get(slotIdx)
            const tpl = newSlotTemplates?.get(`container:${slotIdx}`)
            if (existing) {
              this.containerSlots.set(slotIdx, {
                ...existing,
                count,
                has_stack_id: newStackId !== undefined ? true : existing.has_stack_id,
                stack_id: newStackId ?? existing.stack_id,
              })
            } else if (tpl && tpl.network_id) {
              this.containerSlots.set(slotIdx, {
                network_id: tpl.network_id,
                count,
                metadata: tpl.metadata ?? 0,
                has_stack_id: newStackId !== undefined,
                stack_id: newStackId,
                block_runtime_id: tpl.block_runtime_id ?? 0,
                extra: tpl.extra ?? { has_nbt: 0, can_place_on: [], can_destroy: [] },
              })
            }
          }
        } else if (cid === 'offhand') {
          if (count <= 0) this.offhand = null
          else if (this.offhand) {
            this.offhand = { ...this.offhand, count, stack_id: newStackId ?? this.offhand.stack_id }
          }
        }
      }
    }
  }

  getItemName(item: RawBedrockItem | null | undefined): string {
    if (!item || !item.network_id) return 'air'
    return this.idToName.get(item.network_id) ?? `item_${item.network_id}`
  }

  getHeldItem(): RawBedrockItem | null {
    return this.slots.get(this.selectedHotbarSlot) ?? null
  }

  findSlotByName(
    itemName: string,
    searchRange: 'all' | 'hotbar' = 'all',
  ): { slot: number; item: RawBedrockItem } | null {
    const target = itemName.replace(/^minecraft:/, '').toLowerCase()
    const maxSlot = searchRange === 'hotbar' ? 8 : 35
    // Prefer exact match first, then suffix/contains match
    for (let s = 0; s <= maxSlot; s++) {
      const it = this.slots.get(s)
      if (!it) continue
      const nm = this.getItemName(it).toLowerCase()
      if (nm === target) return { slot: s, item: it }
    }
    for (let s = 0; s <= maxSlot; s++) {
      const it = this.slots.get(s)
      if (!it) continue
      const nm = this.getItemName(it).toLowerCase()
      if (nm.endsWith(`_${target}`) || nm.includes(target)) return { slot: s, item: it }
    }
    return null
  }

  findEmptySlot(preferHotbar = true): number {
    if (preferHotbar) {
      for (let s = 0; s < 9; s++) if (!this.slots.has(s)) return s
    }
    for (let s = 9; s < 36; s++) if (!this.slots.has(s)) return s
    for (let s = 0; s < 9; s++) if (!this.slots.has(s)) return s
    return -1
  }

  findStackableOrEmptySlot(networkId: number, maxStack = 64): number {
    for (let s = 0; s < 36; s++) {
      const it = this.slots.get(s)
      if (it && it.network_id === networkId && it.count < maxStack) return s
    }
    return this.findEmptySlot(true)
  }

  countItem(itemName: string): number {
    const target = itemName.replace(/^minecraft:/, '').toLowerCase()
    let total = 0
    for (const it of this.slots.values()) {
      const nm = this.getItemName(it).toLowerCase()
      if (nm === target) total += it.count
    }
    return total
  }

  /** Match a `RecipeIngredient` against an item name in the player's inventory. */
  matchesIngredient(ing: BedrockRecipeIngredient, itemName: string): boolean {
    if (ing.type !== 'valid') return false
    const short = itemName.replace(/^minecraft:/, '').toLowerCase()
    if (ing.descriptor_type === 'name' && ing.name) {
      return ing.name.replace(/^minecraft:/, '').toLowerCase() === short
    }
    if (ing.descriptor_type === 'item_tag' && ing.tag) {
      const tag = ing.tag.replace(/^minecraft:/, '').toLowerCase()
      if (tag === 'planks') return short.endsWith('_planks')
      if (tag === 'logs' || tag === 'logs_that_burn')
        return short.endsWith('_log') || short.endsWith('_wood') || short.endsWith('_stem')
      if (tag === 'stone_crafting_materials' || tag === 'stone_tool_materials')
        return short === 'cobblestone' || short === 'cobbled_deepslate' || short === 'blackstone'
      if (tag === 'coals') return short === 'coal' || short === 'charcoal'
      if (tag === 'wool') return short.endsWith('_wool')
      if (tag === 'wooden_slabs') return short.endsWith('_slab') && !short.includes('stone') && !short.includes('brick')
      return short.includes(tag)
    }
    return false
  }

  /** Find a craftable recipe for `itemName` given current inventory and grid size (2 or 3). */
  findCraftableRecipe(
    itemName: string,
    maxGridSize: 2 | 3,
  ): {
    recipe: BedrockRecipe
    assignments: Array<{ gridIndex: number; invSlot: number; item: RawBedrockItem; count: number }>
  } | null {
    const short = itemName.replace(/^minecraft:/, '').toLowerCase()
    const candidates = (this.recipesByOutput.get(short) ?? []).filter(
      (r) =>
        (r.block === 'crafting_table' || r.block === 'inventory') && r.width <= maxGridSize && r.height <= maxGridSize,
    )

    // Prioritize simpler/standard recipes (fewer unique tags, exact name match)
    candidates.sort((a, b) => {
      const aExact = a.recipeId.endsWith(`:${short}`) ? 0 : 1
      const bExact = b.recipeId.endsWith(`:${short}`) ? 0 : 1
      return aExact - bExact || a.width * a.height - b.width * b.height
    })

    for (const rec of candidates) {
      // Simulate reserving counts from inventory slots
      const remaining = new Map<number, number>()
      for (const [slot, it] of this.slots) remaining.set(slot, it.count)

      const assignments: Array<{ gridIndex: number; invSlot: number; item: RawBedrockItem; count: number }> = []
      let ok = true

      if (rec.kind === 'shaped') {
        for (let row = 0; row < rec.height && ok; row++) {
          for (let col = 0; col < rec.width && ok; col++) {
            const ing = rec.input[row * rec.width + col]
            if (!ing || ing.type !== 'valid' || ing.descriptor_type === 'empty') continue
            const need = Math.max(1, ing.count || 1)
            let picked = false
            for (const [slot, it] of this.slots) {
              const avail = remaining.get(slot) ?? 0
              if (avail >= need && this.matchesIngredient(ing, this.getItemName(it))) {
                remaining.set(slot, avail - need)
                assignments.push({ gridIndex: row * maxGridSize + col, invSlot: slot, item: it, count: need })
                picked = true
                break
              }
            }
            if (!picked) ok = false
          }
        }
      } else {
        let gridIdx = 0
        for (const ing of rec.input) {
          if (!ing || ing.type !== 'valid' || ing.descriptor_type === 'empty') continue
          const need = Math.max(1, ing.count || 1)
          let picked = false
          for (const [slot, it] of this.slots) {
            const avail = remaining.get(slot) ?? 0
            if (avail >= need && this.matchesIngredient(ing, this.getItemName(it))) {
              remaining.set(slot, avail - need)
              assignments.push({ gridIndex: gridIdx++, invSlot: slot, item: it, count: need })
              picked = true
              break
            }
          }
          if (!picked) {
            ok = false
            break
          }
        }
      }

      if (ok && assignments.length > 0) {
        return { recipe: rec, assignments }
      }
    }
    return null
  }

  toInventorySlots(): InventorySlot[] {
    return [...this.slots.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([slot, it]) => ({
        slot,
        name: this.getItemName(it),
        count: it.count,
        itemId: it.network_id,
        stackId: it.stack_id,
        metadata: it.metadata,
      }))
  }

  toArmorSlots(): InventorySlot[] {
    return [...this.armor.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([slot, it]) => ({
        slot: 36 + slot,
        name: this.getItemName(it),
        count: it.count,
        itemId: it.network_id,
        stackId: it.stack_id,
      }))
  }

  toContainerSlots(): InventorySlot[] {
    return [...this.containerSlots.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([slot, it]) => ({
        slot,
        name: this.getItemName(it),
        count: it.count,
        itemId: it.network_id,
        stackId: it.stack_id,
      }))
  }
}

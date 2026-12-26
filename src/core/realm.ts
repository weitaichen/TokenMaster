/**
 * Cultivation rank derived from lifetime weighted tokens.
 *
 * The point is that the "+N" floating off the pet accumulates into something,
 * the way training does — a rolling window alone always returns to zero.
 *
 * One level per 30M weighted tokens, ten levels per realm, advancing
 * 練氣 → 築基 → 結丹 → 元嬰 → 化神. Progress stops at 化神 LV10; there is no
 * rank beyond it, so the bar simply sits full rather than rolling over.
 */
export const REALM_NAMES = ['練氣', '築基', '結丹', '元嬰', '化神'] as const

export type RealmName = (typeof REALM_NAMES)[number]

export const TOKENS_PER_LEVEL = 30_000_000
export const LEVELS_PER_REALM = 10

/** Total levels across every realm — 50 at 30M each, so 1.5B to cap out. */
export const MAX_LEVEL = REALM_NAMES.length * LEVELS_PER_REALM

export interface Realm {
  /** Realm name, e.g. 結丹. */
  name: RealmName
  /** Level within the realm, 1–10. This is the number shown as "LV". */
  level: number
  /** Overall level across all realms, 1–50. */
  absoluteLevel: number
  /** True once 化神 LV10 is reached and there is nothing further. */
  maxed: boolean
  /** Progress toward the next level, 0–1. Always 1 when maxed. */
  progress: number
  /** Weighted tokens still needed for the next level; 0 when maxed. */
  remaining: number
}

export function realmFor(lifetimeWeighted: number): Realm {
  const value = Math.max(0, lifetimeWeighted)

  // Level 1 spans [0, 30M), level 2 spans [30M, 60M), and so on.
  const absoluteLevel = Math.min(MAX_LEVEL, Math.floor(value / TOKENS_PER_LEVEL) + 1)
  const maxed = absoluteLevel >= MAX_LEVEL && value >= MAX_LEVEL * TOKENS_PER_LEVEL

  const realmIndex = Math.min(REALM_NAMES.length - 1, Math.floor((absoluteLevel - 1) / LEVELS_PER_REALM))
  const level = ((absoluteLevel - 1) % LEVELS_PER_REALM) + 1

  const levelFloor = (absoluteLevel - 1) * TOKENS_PER_LEVEL
  const progress = maxed ? 1 : Math.min(1, (value - levelFloor) / TOKENS_PER_LEVEL)
  const remaining = maxed ? 0 : Math.max(0, levelFloor + TOKENS_PER_LEVEL - value)

  return { name: REALM_NAMES[realmIndex]!, level, absoluteLevel, maxed, progress, remaining }
}

/** e.g. "結丹 · LV5". */
export function formatRealm(realm: Realm): string {
  return `${realm.name} · LV${realm.level}`
}

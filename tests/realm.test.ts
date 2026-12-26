import { describe, expect, it } from 'vitest'
import {
  LEVELS_PER_REALM,
  MAX_LEVEL,
  REALM_NAMES,
  TOKENS_PER_LEVEL,
  formatRealm,
  realmFor,
} from '../src/core/realm.js'

const M = 1_000_000

describe('realmFor', () => {
  it('starts a fresh user at 練氣 LV1', () => {
    const r = realmFor(0)
    expect(r.name).toBe('練氣')
    expect(r.level).toBe(1)
    expect(r.absoluteLevel).toBe(1)
    expect(r.progress).toBe(0)
  })

  it('advances one level per 30M weighted tokens', () => {
    expect(realmFor(29 * M).level).toBe(1)
    expect(realmFor(30 * M).level).toBe(2)
    expect(realmFor(59 * M).level).toBe(2)
    expect(realmFor(60 * M).level).toBe(3)
  })

  it('rolls into the next realm after ten levels', () => {
    // 練氣 LV10 spans 270M–300M; 300M is 築基 LV1.
    expect(realmFor(299 * M)).toMatchObject({ name: '練氣', level: 10 })
    expect(realmFor(300 * M)).toMatchObject({ name: '築基', level: 1 })
    expect(realmFor(330 * M)).toMatchObject({ name: '築基', level: 2 })
  })

  it('walks the realms in order', () => {
    const perRealm = LEVELS_PER_REALM * TOKENS_PER_LEVEL
    REALM_NAMES.forEach((name, index) => {
      expect(realmFor(index * perRealm).name).toBe(name)
      expect(realmFor(index * perRealm).level).toBe(1)
    })
  })

  it('places the current real lifetime total at 結丹', () => {
    // ~751M on the development machine: 751/30 = level 26 -> realm 3, LV6.
    const r = realmFor(751_449_603)
    expect(r.name).toBe('結丹')
    expect(r.level).toBe(6)
    expect(r.absoluteLevel).toBe(26)
  })

  it('reports progress and the shortfall to the next level', () => {
    const r = realmFor(45 * M) // halfway through level 2
    expect(r.progress).toBeCloseTo(0.5, 6)
    expect(r.remaining).toBeCloseTo(15 * M, 6)
  })

  it('caps at 化神 LV10 without rolling over', () => {
    const cap = MAX_LEVEL * TOKENS_PER_LEVEL // 1.5B
    const atCap = realmFor(cap)
    expect(atCap).toMatchObject({ name: '化神', level: 10, maxed: true, progress: 1, remaining: 0 })

    const beyond = realmFor(cap * 10)
    expect(beyond).toMatchObject({ name: '化神', level: 10, maxed: true })
    expect(beyond.absoluteLevel).toBe(MAX_LEVEL)
  })

  it('treats negative input as zero', () => {
    expect(realmFor(-5)).toMatchObject({ name: '練氣', level: 1 })
  })

  it('formats as name · LV', () => {
    expect(formatRealm(realmFor(751_449_603))).toBe('結丹 · LV6')
    expect(formatRealm(realmFor(0))).toBe('練氣 · LV1')
  })
})

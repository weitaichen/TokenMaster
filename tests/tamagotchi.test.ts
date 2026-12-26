import { describe, expect, it } from 'vitest'
import { REALM_NAMES, TOKENS_PER_LEVEL } from '../src/core/realm.js'
import {
  HATCH_WEIGHTED,
  STAGES,
  STAGE_ART,
  TAMAGOTCHI_PALETTE,
  TamagotchiCharacter,
  stageFor,
} from '../src/renderer/tamagotchi.js'

describe('tamagotchi art', () => {
  // Hand-counted pixel rows are exactly the sort of thing that goes wrong
  // silently: a frame one column short still draws, just misaligned, and it
  // would only ever be noticed by staring at the pet.
  it('every frame is exactly 16x16', () => {
    for (const stage of STAGES) {
      const art = STAGE_ART[stage]
      for (const [animation, frames] of Object.entries({ idle: art.idle, cultivate: art.cultivate })) {
        frames.forEach((frame, index) => {
          const where = `${stage}/${animation}[${index}]`
          expect(frame.length, `${where} row count`).toBe(16)
          frame.forEach((row, y) => {
            expect(row.length, `${where} row ${y} width`).toBe(16)
          })
        })
      }
    }
  })

  it('every pixel is a known palette key or transparent', () => {
    const allowed = new Set([...Object.keys(TAMAGOTCHI_PALETTE), '.'])
    for (const stage of STAGES) {
      const art = STAGE_ART[stage]
      for (const frames of [art.idle, art.cultivate]) {
        for (const frame of frames) {
          for (const row of frame) {
            for (const ch of row) {
              expect(allowed.has(ch), `${stage}: unknown pixel "${ch}"`).toBe(true)
            }
          }
        }
      }
    }
  })

  it('gives every stage a distinct silhouette', () => {
    // Two realms sharing artwork would make levelling up look broken.
    const rendered = STAGES.map((s) => STAGE_ART[s].idle[0]!.join('\n'))
    expect(new Set(rendered).size).toBe(STAGES.length)
  })

  it('names every stage distinctly', () => {
    const names = STAGES.map((s) => STAGE_ART[s].displayName)
    expect(new Set(names).size).toBe(STAGES.length)
  })
})

describe('stageFor', () => {
  it('starts as an egg on a fresh install', () => {
    expect(stageFor(0)).toBe('egg')
  })

  it('stays an egg right up to the hatching threshold', () => {
    expect(stageFor(HATCH_WEIGHTED - 1)).toBe('egg')
    expect(stageFor(HATCH_WEIGHTED)).toBe('練氣')
  })

  it('follows the cultivation realm once hatched', () => {
    // One realm is ten levels, so the first token of realm N sits at
    // N * 10 * TOKENS_PER_LEVEL.
    REALM_NAMES.forEach((realm, index) => {
      const atRealmStart = index * 10 * TOKENS_PER_LEVEL
      expect(stageFor(Math.max(atRealmStart, HATCH_WEIGHTED))).toBe(realm)
    })
  })

  it('holds at the final form rather than falling off the end', () => {
    expect(stageFor(Number.MAX_SAFE_INTEGER)).toBe('化神')
  })

  it('treats a nonsense total as unhatched instead of throwing', () => {
    expect(stageFor(Number.NaN)).toBe('egg')
    expect(stageFor(-1)).toBe('egg')
  })
})

describe('TamagotchiCharacter', () => {
  it('reports a change only when the form actually changes', () => {
    const pet = new TamagotchiCharacter()
    expect(pet.stage).toBe('egg')
    expect(pet.setStage('egg')).toBe(false)
    expect(pet.setStage('練氣')).toBe(true)
    expect(pet.setStage('練氣')).toBe(false)
  })

  it('carries a display name that follows the stage', () => {
    const pet = new TamagotchiCharacter()
    const asEgg = pet.displayName
    pet.setStage('化神')
    expect(pet.displayName).not.toBe(asEgg)
  })

  it('offers both animations at every stage', () => {
    const pet = new TamagotchiCharacter()
    for (const stage of STAGES) {
      pet.setStage(stage)
      expect(pet.has('idle')).toBe(true)
      expect(pet.has('cultivate')).toBe(true)
      expect(pet.frameCount('idle')).toBeGreaterThan(0)
      expect(pet.frameCount('cultivate')).toBeGreaterThan(0)
    }
  })

  it('draws only inside its own 16x16 box', () => {
    // The panel sits directly above the sprite, so a frame that painted outside
    // its box would bleed into it.
    const painted: Array<{ x: number; y: number }> = []
    const ctx = {
      set fillStyle(_v: string) {},
      fillRect: (x: number, y: number) => painted.push({ x, y }),
    } as unknown as CanvasRenderingContext2D

    const pet = new TamagotchiCharacter()
    for (const stage of STAGES) {
      pet.setStage(stage)
      for (const animation of ['idle', 'cultivate']) {
        for (let frame = 0; frame < pet.frameCount(animation); frame++) {
          pet.draw(ctx, animation, frame, 0, 0, 1)
        }
      }
    }

    expect(painted.length).toBeGreaterThan(0)
    for (const { x, y } of painted) {
      expect(x).toBeGreaterThanOrEqual(0)
      expect(x).toBeLessThan(16)
      expect(y).toBeGreaterThanOrEqual(0)
      expect(y).toBeLessThan(16)
    }
  })
})

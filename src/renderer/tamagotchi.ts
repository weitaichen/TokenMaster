import { REALM_NAMES, realmFor, type RealmName } from '../core/realm.js'
import type { CharacterRenderer } from './sprite.js'

/**
 * The evolving pet: an egg that hatches and then changes shape at every
 * cultivation realm.
 *
 * The art is authored here as string pixels rather than loaded from a sprite
 * pack, which is the point — every other character in this app is third-party
 * artwork carrying a licence to honour, and these frames are original to the
 * project. Nothing to attribute, nothing to re-check if the upstream pack ever
 * changes its terms.
 *
 * Sixteen by sixteen to match the sheet packs, so switching modes never changes
 * the pet's size on screen.
 */

const PALETTE: Record<string, string> = {
  K: '#1a1420', // outline
  W: '#ece7dc', // shell, robe
  S: '#f2d3a0', // skin
  P: '#e8a0b4', // shell speckle
  B: '#3c6ce8', // sash
  Y: '#f2c744', // golden core
  V: '#a08ce8', // nascent soul
  G: '#8ce8c0', // qi
}

/* ── 蛋 ─────────────────────────────────────────────────────────────────── */

const EGG = [
  '................',
  '................',
  '......KKKK......',
  '.....KWWWWK.....',
  '....KWWWWWWK....',
  '....KWPWWPWK....',
  '...KWWWWWWWWK...',
  '...KWPWWWWPWK...',
  '...KWWWWWWWWK...',
  '...KWWPWWPWWK...',
  '...KWWWWWWWWK...',
  '....KWWWWWWK....',
  '....KWWWWWWK....',
  '.....KKKKKK.....',
  '................',
  '................',
]

/** Cracking, with qi leaking out — the egg is being fed and knows it. */
const EGG_CULTIVATE = [
  '................',
  '....G.......G...',
  '......KKKK......',
  '.....KWWWWK.....',
  '....KWWWWWWK....',
  '....KWPWWPWK....',
  '...KWWWWWWWWK...',
  '...KWPWKWWPWK...',
  '...KWWWKWWWWK...',
  '...KWWPKWPWWK...',
  '...KWWWWWWWWK...',
  '....KWWWWWWK....',
  '....KWWWWWWK....',
  '.....KKKKKK.....',
  '...G........G...',
  '................',
]

/* ── 練氣 ───────────────────────────────────────────────────────────────── */

const QI = [
  '................',
  '................',
  '.......KK.......',
  '......KWWK......',
  '.....KKWWKK.....',
  '.....KSSSSK.....',
  '....KSSSSSSK....',
  '....KSKSSKSK....',
  '....KSSSSSSK....',
  '....KSSSSSSK....',
  '.....KSSSSK.....',
  '......KKKK......',
  '......K..K......',
  '................',
  '................',
  '................',
]

const QI_CULTIVATE = [
  '................',
  '....G......G....',
  '.......KK.......',
  '......KWWK......',
  '.....KKWWKK.....',
  '..K..KSSSSK..K..',
  '..K.KSSSSSSK.K..',
  '..KKKSKSSKSKKK..',
  '....KSSSSSSK....',
  '....KSSSSSSK....',
  '.....KSSSSK.....',
  '......KKKK......',
  '......K..K......',
  '....G......G....',
  '................',
  '................',
]

/* ── 築基 ───────────────────────────────────────────────────────────────── */

const FOUNDATION = [
  '................',
  '................',
  '......KKKK......',
  '.....KSSSSK.....',
  '....KSKSSKSK....',
  '....KSSSSSSK....',
  '.....KSSSSK.....',
  '....KWWWWWWK....',
  '...KWWWWWWWWK...',
  '...KWWBBBBWWK...',
  '...KWWWWWWWWK...',
  '....KWWWWWWK....',
  '....KWWKKWWK....',
  '.....KK..KK.....',
  '................',
  '................',
]

const FOUNDATION_CULTIVATE = [
  '................',
  '...G........G...',
  '......KKKK......',
  '.....KSSSSK.....',
  '....KSKSSKSK....',
  '....KSSSSSSK....',
  '.....KSSSSK.....',
  '..GKKWWWWWWKKG..',
  '..GKWWWWWWWWKG..',
  '...KWWBBBBWWK...',
  '...KWWWWWWWWK...',
  '....KWWWWWWK....',
  '....KWWKKWWK....',
  '.....KK..KK.....',
  '...G........G...',
  '................',
]

/* ── 結丹 ───────────────────────────────────────────────────────────────── */

const CORE = [
  '................',
  '......KKKK......',
  '.....KSSSSK.....',
  '....KSKSSKSK....',
  '....KSSSSSSK....',
  '.....KSSSSK.....',
  '....KWWWWWWK....',
  '...KWWWWWWWWK...',
  '...KWWWYYWWWK...',
  '...KWWYYYYWWK...',
  '...KWWWYYWWWK...',
  '....KWWWWWWK....',
  '....KWWKKWWK....',
  '.....KK..KK.....',
  '................',
  '................',
]

const CORE_CULTIVATE = [
  '................',
  '......KKKK......',
  '.....KSSSSK.....',
  '....KSKSSKSK....',
  '....KSSSSSSK....',
  '.....KSSSSK.....',
  '..YKKWWWWWWKKY..',
  '..YKWWWYYWWWKY..',
  '..YKWYYYYYYWKY..',
  '..YKWWWYYWWWKY..',
  '...KWWWWWWWWK...',
  '....KWWWWWWK....',
  '....KWWKKWWK....',
  '.....KK..KK.....',
  '...Y........Y...',
  '................',
]

/* ── 元嬰 ───────────────────────────────────────────────────────────────── */

const SOUL = [
  '.......VV.......',
  '......VKKV......',
  '.......VV.......',
  '......KKKK......',
  '.....KSSSSK.....',
  '....KSKSSKSK....',
  '....KSSSSSSK....',
  '.....KSSSSK.....',
  '....KWWWWWWK....',
  '...KWWWVVWWWK...',
  '...KWWVVVVWWK...',
  '...KWWWVVWWWK...',
  '....KWWWWWWK....',
  '....KWWKKWWK....',
  '.....KK..KK.....',
  '................',
]

const SOUL_CULTIVATE = [
  '..G....VV....G..',
  '......VKKV......',
  '...G...VV...G...',
  '......KKKK......',
  '.....KSSSSK.....',
  '....KSKSSKSK....',
  '....KSSSSSSK....',
  '.....KSSSSK.....',
  '..VKKWWWWWWKKV..',
  '..VKWWWVVWWWKV..',
  '..VKWVVVVVVWKV..',
  '...KWWWVVWWWK...',
  '....KWWWWWWK....',
  '....KWWKKWWK....',
  '.....KK..KK.....',
  '...G........G...',
]

/* ── 化神 ───────────────────────────────────────────────────────────────── */

const SPIRIT = [
  '....G..GG..G....',
  '.....KKKKKK.....',
  '....KSSSSSSK....',
  '....KSKSSKSK....',
  '....KSSSSSSK....',
  '.....KSSSSK.....',
  '..GKKWWWWWWKKG..',
  '..GKWWWGGWWWKG..',
  '..GKWGGGGGGWKG..',
  '..GKWWWGGWWWKG..',
  '...KWWWWWWWWK...',
  '....KWWWWWWK....',
  '....KWWKKWWK....',
  '.....KK..KK.....',
  '...G........G...',
  '................',
]

const SPIRIT_CULTIVATE = [
  '..G.G..GG..G.G..',
  '..G..KKKKKK..G..',
  '...GKSSSSSSKG...',
  '....KSKSSKSK....',
  '...GKSSSSSSKG...',
  '.....KSSSSK.....',
  '.GGKKWWWWWWKKGG.',
  '.GGKWWWGGWWWKGG.',
  '.GGKWGGGGGGWKGG.',
  '.GGKWWWGGWWWKGG.',
  '..GKWWWWWWWWKG..',
  '...KWWWWWWWWK...',
  '....KWWKKWWK....',
  '.....KK..KK.....',
  '..G.G......G.G..',
  '................',
]

/**
 * How much weighted usage hatches the egg.
 *
 * Small on purpose — roughly one working session. The egg is meant to be a
 * beginning the user sees rather than a wall they have to grind past, and a
 * pet that never changes on the first day reads as broken rather than patient.
 */
export const HATCH_WEIGHTED = 1_000_000

export type Stage = 'egg' | RealmName

/** Every stage in evolution order, for tests and for the menu preview. */
export const STAGES: readonly Stage[] = ['egg', ...REALM_NAMES]

/** Which form the pet has at a given cultivation total. */
export function stageFor(lifetimeWeighted: number): Stage {
  if (!Number.isFinite(lifetimeWeighted) || lifetimeWeighted < HATCH_WEIGHTED) return 'egg'
  return realmFor(lifetimeWeighted).name
}

interface StageArt {
  idle: string[][]
  cultivate: string[][]
  displayName: string
}

/** Copies art sideways, so the egg can rock without a second frame being drawn
 *  by hand — a shifted copy is exactly what the wobble is. */
function shifted(art: string[], dx: number): string[] {
  return art.map((row) => {
    if (dx > 0) return '.'.repeat(dx) + row.slice(0, row.length - dx)
    return row.slice(-dx) + '.'.repeat(-dx)
  })
}

const ART: Record<Stage, StageArt> = {
  // The egg cannot act, so it rocks instead: idle alternates between upright
  // and tipped, which is the whole of its personality.
  egg: { idle: [EGG, shifted(EGG, 1)], cultivate: [EGG_CULTIVATE, EGG], displayName: '蛋' },
  練氣: { idle: [QI], cultivate: [QI_CULTIVATE, QI], displayName: '雛' },
  築基: { idle: [FOUNDATION], cultivate: [FOUNDATION_CULTIVATE, FOUNDATION], displayName: '築基修士' },
  結丹: { idle: [CORE], cultivate: [CORE_CULTIVATE, CORE], displayName: '金丹修士' },
  元嬰: { idle: [SOUL], cultivate: [SOUL_CULTIVATE, SOUL], displayName: '元嬰真人' },
  化神: { idle: [SPIRIT], cultivate: [SPIRIT_CULTIVATE, SPIRIT], displayName: '化神大能' },
}

/** Exposed so a test can check every frame, not just the ones a run happens to draw. */
export const STAGE_ART = ART
export const TAMAGOTCHI_PALETTE = PALETTE

export class TamagotchiCharacter implements CharacterRenderer {
  readonly frameWidth = 16
  readonly frameHeight = 16

  private current: Stage = 'egg'

  get stage(): Stage {
    return this.current
  }

  /** Returns whether the form actually changed, so the caller can celebrate. */
  setStage(stage: Stage): boolean {
    if (stage === this.current) return false
    this.current = stage
    return true
  }

  get displayName(): string {
    return ART[this.current].displayName
  }

  has(animation: string): boolean {
    return animation === 'idle' || animation === 'cultivate'
  }

  frameCount(animation: string): number {
    return this.framesFor(animation).length
  }

  fps(animation: string): number {
    if (animation === 'cultivate') return 8
    // The egg rocks slowly; everything else holds still between gains.
    return this.current === 'egg' ? 1.5 : 2
  }

  loops(): boolean {
    return true
  }

  draw(
    ctx: CanvasRenderingContext2D,
    animation: string,
    frame: number,
    dx: number,
    dy: number,
    scale: number,
  ): void {
    const set = this.framesFor(animation)
    const art = set[frame % set.length]!

    const x0 = Math.round(dx)
    const y0 = Math.round(dy)
    const step = Math.max(1, Math.round(scale))

    for (let row = 0; row < art.length; row++) {
      const line = art[row]!
      for (let col = 0; col < line.length; col++) {
        const colour = PALETTE[line[col]!]
        if (!colour) continue
        ctx.fillStyle = colour
        ctx.fillRect(x0 + col * step, y0 + row * step, step, step)
      }
    }
  }

  private framesFor(animation: string): string[][] {
    const art = ART[this.current]
    return animation === 'cultivate' ? art.cultivate : art.idle
  }
}

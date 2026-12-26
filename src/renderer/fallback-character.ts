import type { CharacterRenderer } from './sprite.js'

/**
 * A built-in 16x16 pixel figure, drawn from string art so the app is never
 * blank. It stands in when no sprite pack is installed, or when one fails to
 * load — the user still gets a working pet and a clear reason in the tray.
 */

const PALETTE: Record<string, string> = {
  K: '#1a1420', // outline
  H: '#2b2438', // hair
  S: '#f2c9a0', // skin
  W: '#ece7dc', // robe
  B: '#3c6ce8', // sash
  G: '#8ce8c0', // qi glow, cultivating frame only
}

const IDLE = [
  '................',
  '......KKKK......',
  '.....KHHHHK.....',
  '....KHHHHHHK....',
  '....KHSSSSHK....',
  '....KSKSSKSK....',
  '....KSSSSSSK....',
  '.....KSSSSK.....',
  '......KSSK......',
  '...KKWWWWWWKK...',
  '..KWWWWWWWWWWK..',
  '..KWWBBBBBBWWK..',
  '..KWWWWWWWWWWK..',
  '...KWWWWWWWWK...',
  '....KWWKKWWK....',
  '....KKK..KKK....',
]

/** Arms raised, qi gathering at the palms. */
const CULTIVATE = [
  '................',
  '..G...KKKK...G..',
  '.GGG.KHHHHK.GGG.',
  '..G.KHHHHHHK.G..',
  '....KHSSSSHK....',
  '....KSKSSKSK....',
  '....KSSSSSSK....',
  '.....KSSSSK.....',
  '..K...KSSK...K..',
  '..KKKWWWWWWKKK..',
  '..KWWWWWWWWWWK..',
  '..KWWBBBBBBWWK..',
  '..KWWWWWWWWWWK..',
  '...KWWWWWWWWK...',
  '....KWWKKWWK....',
  '....KKK..KKK....',
]

const FRAMES: Record<string, string[][]> = {
  idle: [IDLE],
  cultivate: [CULTIVATE, IDLE],
}

export class FallbackCharacter implements CharacterRenderer {
  readonly frameWidth = 16
  readonly frameHeight = 16
  readonly displayName = '李逍遙'

  has(animation: string): boolean {
    return animation in FRAMES
  }

  frameCount(animation: string): number {
    return FRAMES[animation]?.length ?? 1
  }

  fps(animation: string): number {
    return animation === 'cultivate' ? 8 : 2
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
    const set = FRAMES[animation] ?? FRAMES.idle!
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
}

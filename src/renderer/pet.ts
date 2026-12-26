import type { CharacterRenderer } from './sprite.js'

export type PetState = 'idle' | 'cultivate' | 'drag'

/** Sentinel for a state that lasts until something explicitly ends it. */
export const HOLD = Number.POSITIVE_INFINITY

/** Blank sprite-pixels reserved around the character so the idle bob and the
 *  cultivating frame's raised arms are not clipped. */
const PADDING = 2

/**
 * Owns the canvas and the animation loop.
 *
 * The canvas is sized in whole device pixels so pixel art stays sharp at any
 * display scaling: a 16px sprite at scale 6 on a 125% display becomes an
 * integer 8x rather than a blurry 7.5x.
 */
export class Pet {
  private character: CharacterRenderer
  private state: PetState = 'idle'
  private frame = 0
  private frameAccumulator = 0
  private stateExpiry = 0
  private lastTime = 0
  private rafId: number | null = null
  private deviceScale = 1

  constructor(
    private readonly canvas: HTMLCanvasElement,
    character: CharacterRenderer,
    private scale: number,
  ) {
    this.character = character
    this.resize()
  }

  setCharacter(character: CharacterRenderer): void {
    this.character = character
    this.frame = 0
    this.resize()
  }

  setScale(scale: number): void {
    this.scale = scale
    this.resize()
  }

  /**
   * Switches animation for a while, then falls back to idle. Pass `HOLD` for a
   * state that persists until `release()` — dragging lasts as long as the
   * pointer is down, which is not known in advance.
   */
  trigger(state: PetState, durationMs: number): void {
    this.state = state
    this.frame = 0
    this.frameAccumulator = 0
    this.stateExpiry = performance.now() + durationMs
    this.canvas.classList.toggle('dragging', state === 'drag')
  }

  /** Ends a held state immediately. */
  release(): void {
    this.state = 'idle'
    this.frame = 0
    this.frameAccumulator = 0
    this.stateExpiry = 0
    this.canvas.classList.remove('dragging')
  }

  get currentState(): PetState {
    return this.state
  }

  start(): void {
    if (this.rafId !== null) return
    this.lastTime = performance.now()
    const step = (time: number) => {
      this.tick(time)
      this.rafId = requestAnimationFrame(step)
    }
    this.rafId = requestAnimationFrame(step)
  }

  stop(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId)
    this.rafId = null
  }

  /** Where the character actually sits, in CSS pixels relative to the canvas —
   *  used for hit testing so the click-through region matches the art, not the
   *  canvas rectangle. */
  get spriteBoxCss(): { x: number; y: number; width: number; height: number } {
    const cssPerSprite = this.deviceScale / (window.devicePixelRatio || 1)
    return {
      x: PADDING * cssPerSprite,
      y: PADDING * cssPerSprite,
      width: this.character.frameWidth * cssPerSprite,
      height: this.character.frameHeight * cssPerSprite,
    }
  }

  private resize(): void {
    const dpr = window.devicePixelRatio || 1
    // Round to whole device pixels per sprite pixel; never below 1.
    this.deviceScale = Math.max(1, Math.round(this.scale * dpr))

    const spriteW = this.character.frameWidth + PADDING * 2
    const spriteH = this.character.frameHeight + PADDING * 2

    this.canvas.width = spriteW * this.deviceScale
    this.canvas.height = spriteH * this.deviceScale
    this.canvas.style.width = `${this.canvas.width / dpr}px`
    this.canvas.style.height = `${this.canvas.height / dpr}px`
  }

  private tick(time: number): void {
    const delta = Math.min(100, time - this.lastTime)
    this.lastTime = time

    if (this.state !== 'idle' && time >= this.stateExpiry) {
      this.state = 'idle'
      this.frame = 0
      this.frameAccumulator = 0
      this.canvas.classList.remove('dragging')
    }

    const animation = this.character.has(this.state) ? this.state : 'idle'
    const fps = Math.max(1, this.character.fps(animation))

    this.frameAccumulator += delta
    const frameDuration = 1000 / fps
    while (this.frameAccumulator >= frameDuration) {
      this.frameAccumulator -= frameDuration
      this.frame += 1
    }

    const count = Math.max(1, this.character.frameCount(animation))
    if (!this.character.loops(animation) && this.frame >= count) this.frame = count - 1

    this.render(animation, time)
  }

  private render(animation: string, time: number): void {
    const ctx = this.canvas.getContext('2d')
    if (!ctx) return

    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)

    // A slow one-pixel rise and fall, so an idle pet still looks alive. While
    // being carried it bounces faster and further, which sells the lift.
    const bobPeriod = this.state === 'cultivate' ? 320 : this.state === 'drag' ? 200 : 1600
    const wave = Math.sin((time / bobPeriod) * Math.PI * 2)
    const bob = this.state === 'drag' ? Math.round(wave * 1.5) : wave > 0 ? 1 : 0

    this.character.draw(
      ctx,
      animation,
      this.frame,
      PADDING * this.deviceScale,
      (PADDING - bob) * this.deviceScale,
      this.deviceScale,
    )
  }
}

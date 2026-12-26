import type { CharacterPack } from '../shared/ipc.js'

/**
 * Sprite loading, kept deliberately generic.
 *
 * Nothing here knows about any particular asset pack: a character is described
 * entirely by a `character.json`, so swapping in a different sheet — or the
 * user's own artwork — is a data change, not a code change.
 */

export interface AnimationDef {
  /** Frame indices into the sheet, read left-to-right then top-to-bottom. */
  frames: number[]
  fps: number
  loop: boolean
}

export interface CharacterDef {
  name: string
  displayName: string
  /** Sheet path, relative to the character.json. */
  sheet: string
  frameWidth: number
  frameHeight: number
  /** Frames per sheet row. Defaults to sheet width / frameWidth. */
  columns?: number
  animations: Record<string, AnimationDef>
  credit?: { source: string; license: string; author?: string }
}

export interface CharacterRenderer {
  readonly frameWidth: number
  readonly frameHeight: number
  readonly displayName: string
  has(animation: string): boolean
  frameCount(animation: string): number
  fps(animation: string): number
  loops(animation: string): boolean
  /** Draws one frame at integer device pixels — no smoothing, no subpixels. */
  draw(ctx: CanvasRenderingContext2D, animation: string, frame: number, dx: number, dy: number, scale: number): void
}

export class SheetCharacter implements CharacterRenderer {
  private constructor(
    private readonly def: CharacterDef,
    private readonly image: HTMLImageElement,
    private readonly columns: number,
  ) {}

  static async load(def: CharacterDef, sheetUrl: string): Promise<SheetCharacter> {
    const image = await loadImage(sheetUrl)
    const columns = def.columns ?? Math.max(1, Math.floor(image.naturalWidth / def.frameWidth))
    return new SheetCharacter(def, image, columns)
  }

  get frameWidth(): number {
    return this.def.frameWidth
  }

  get frameHeight(): number {
    return this.def.frameHeight
  }

  get displayName(): string {
    return this.def.displayName
  }

  has(animation: string): boolean {
    return animation in this.def.animations
  }

  frameCount(animation: string): number {
    return this.def.animations[animation]?.frames.length ?? 0
  }

  fps(animation: string): number {
    return this.def.animations[animation]?.fps ?? 6
  }

  loops(animation: string): boolean {
    return this.def.animations[animation]?.loop ?? true
  }

  draw(
    ctx: CanvasRenderingContext2D,
    animation: string,
    frame: number,
    dx: number,
    dy: number,
    scale: number,
  ): void {
    const anim = this.def.animations[animation]
    if (!anim || anim.frames.length === 0) return

    const index = anim.frames[frame % anim.frames.length]!
    const sx = (index % this.columns) * this.def.frameWidth
    const sy = Math.floor(index / this.columns) * this.def.frameHeight

    ctx.imageSmoothingEnabled = false
    ctx.drawImage(
      this.image,
      sx,
      sy,
      this.def.frameWidth,
      this.def.frameHeight,
      Math.round(dx),
      Math.round(dy),
      this.def.frameWidth * scale,
      this.def.frameHeight * scale,
    )
  }
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error(`Could not load sprite sheet: ${url}`))
    image.src = url
  })
}

/**
 * Builds a renderer from a pack supplied by the main process.
 *
 * Packs arrive over IPC with the sheet already inlined as a data URI, because
 * the renderer cannot `fetch()` from the `file://` origin a packaged build runs
 * under. Resolves to null on a bad pack so the caller can fall back rather than
 * leave the user with an empty window.
 */
export async function loadCharacter(pack: CharacterPack): Promise<CharacterRenderer | null> {
  try {
    const def = pack.definition
    if (!def?.frameWidth || !def.frameHeight || !pack.sheetDataUrl) return null
    return await SheetCharacter.load(def as CharacterDef, pack.sheetDataUrl)
  } catch {
    return null
  }
}

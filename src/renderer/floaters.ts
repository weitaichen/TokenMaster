import type { GainEvent } from '../shared/ipc.js'
import { formatInt } from './format.js'

/** Above this, the gain gets the emphasised treatment. Tuned so an ordinary
 *  turn is plain and a heavy one stands out. */
const BIG_GAIN = 100_000

const MAX_CONCURRENT = 6

/**
 * The floating "+N" experience numbers.
 *
 * Rapid bursts are common — a single agent turn can append several records —
 * so floaters are staggered and capped. Without that they stack into an
 * unreadable pile on a busy session.
 */
export class FloaterLayer {
  private active = 0
  private lane = 0

  constructor(private readonly container: HTMLElement) {}

  /** `sourceLabel` tags gains from a provider other than the one on display,
   *  so a number is never mistaken for the visible provider's usage. */
  spawn(gain: GainEvent, sourceLabel: string | null = null): void {
    if (this.active >= MAX_CONCURRENT) return

    const el = document.createElement('div')
    el.className = 'floater'
    if (gain.amount >= BIG_GAIN) el.classList.add('big')

    el.textContent = sourceLabel
      ? `+${formatInt(gain.amount)} · ${sourceLabel}`
      : `+${formatInt(gain.amount)}`
    el.title = `${gain.model}\ninput ${formatInt(gain.counts.input)} · cache write ${formatInt(
      gain.counts.cacheWrite,
    )} · cache read ${formatInt(gain.counts.cacheRead)} · output ${formatInt(gain.counts.output)}`

    // Fan successive floaters sideways so overlapping ones stay legible.
    const offsets = [0, -18, 18, -9, 9, -26]
    el.style.setProperty('--drift', `${offsets[this.lane % offsets.length]}px`)
    this.lane += 1

    this.container.appendChild(el)
    this.active += 1

    let finished = false
    const done = () => {
      if (finished) return // animationend and the safety timer can both fire
      finished = true
      el.remove()
      this.active -= 1
    }
    el.addEventListener('animationend', done, { once: true })
    // Belt and braces: if the animation never fires (window hidden, throttled
    // timers), the node still gets cleaned up.
    setTimeout(done, 3000)
  }
}

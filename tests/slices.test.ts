import { describe, expect, it } from 'vitest'
import { forEachInSlices } from '../src/sources/slices.js'

function busyWait(ms: number): void {
  const end = performance.now() + ms
  while (performance.now() < end) {
    /* spin */
  }
}

describe('forEachInSlices', () => {
  it('lets other work run while it goes, instead of holding the thread throughout', async () => {
    // The window's click-through mouse hook runs on the main thread: a long
    // uninterrupted parse there stalls the cursor across the whole desktop.
    let others = 0
    let done = false
    const other = () => {
      if (done) return
      others += 1
      setImmediate(other)
    }
    setImmediate(other)

    await forEachInSlices(Array.from({ length: 30 }, (_, i) => i), () => busyWait(2), 5)
    done = true

    expect(others).toBeGreaterThan(3)
  })

  it('visits every item once, in order', async () => {
    const seen: number[] = []
    await forEachInSlices([3, 1, 4, 1, 5], (n) => seen.push(n), 5)
    expect(seen).toEqual([3, 1, 4, 1, 5])
  })
})

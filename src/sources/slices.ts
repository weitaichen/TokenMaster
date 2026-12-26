/**
 * How long transcript parsing may hold the main thread before letting anything
 * else run.
 *
 * The pet window is click-through with mouse forwarding, which on Windows puts
 * a low-level mouse hook on the main thread: every mouse movement on the
 * desktop waits for that thread to be free. Reading a backlog after the app was
 * closed parses many megabytes in one go, and the cursor stuttered for as long
 * as it took. A few milliseconds at a time is invisible.
 */
export const PARSE_SLICE_MS = 8

/** Runs `visit` over `items` in order, yielding to the event loop whenever a
 *  slice of work has run longer than `sliceMs`. */
export async function forEachInSlices<T>(
  items: readonly T[],
  visit: (item: T) => void,
  sliceMs: number = PARSE_SLICE_MS,
): Promise<void> {
  let sliceStart = performance.now()
  for (const item of items) {
    visit(item)
    if (performance.now() - sliceStart > sliceMs) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      sliceStart = performance.now()
    }
  }
}

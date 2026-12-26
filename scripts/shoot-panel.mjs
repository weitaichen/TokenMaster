/**
 * Screenshots the real renderer for the README.
 *
 * Drives the browser harness rather than mocking up the UI in an image editor,
 * so what the README shows is literally what the app draws — same stylesheet,
 * same components, same numbers. A headless browser also composites frames,
 * which the in-app preview pane does not when it is hidden.
 *
 * Playwright is deliberately not a dependency — it would add a browser download
 * to everyone's `npm install` for something only the docs need.
 *
 * Run:  npm install playwright --no-save && npx playwright install chromium
 *       npx vite --config vite.preview.config.ts --port 5199 &
 *       node scripts/shoot-panel.mjs
 */
import { chromium } from 'playwright'
import { mkdir } from 'node:fs/promises'

const URL = 'http://localhost:5199/preview.html'
const OUT = 'docs'

const shots = [
  {
    file: 'panel.png',
    // The panel as it looks mid-session: both bars, running conversations.
    setup: async (page) => {
      await page.evaluate(() => document.querySelector('#panel').classList.remove('hidden'))
    },
  },
  {
    file: 'panel-settings.png',
    setup: async (page) => {
      await page.evaluate(() => {
        const p = document.querySelector('#panel')
        p.classList.remove('hidden')
        p.querySelector('.settings-button').click()
      })
    },
  },
  {
    file: 'panel-danger.png',
    // Over 75%: the severity colour every bar shares. Close the form the
    // previous shot opened, or this captures that instead.
    setup: async (page) => {
      await page.evaluate(() => {
        const p = document.querySelector('#panel')
        p.classList.remove('hidden')
        p.querySelector('.settings-cancel').click()
        window.previewSetSessionRatio(0.86)
      })
    },
  },
]

await mkdir(OUT, { recursive: true })

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 420, height: 560 }, deviceScaleFactor: 2 })

await page.goto(URL, { waitUntil: 'networkidle' })
// The harness installs the IPC stub then dynamically imports the renderer.
await page.waitForFunction(() => document.querySelector('.hp-pct')?.textContent !== '0%')

// The log overlay is a harness affordance, not part of the app.
await page.addStyleTag({ content: '#log { display: none !important } body { background: #2c3a2c }' })

for (const shot of shots) {
  await shot.setup(page)
  await page.waitForTimeout(400)
  const panel = await page.locator('#panel .panel')
  await panel.screenshot({ path: `${OUT}/${shot.file}`, scale: 'device' })
  console.log(`  ${OUT}/${shot.file}`)
}

// And the pet itself, sprite only, transparent.
await page.evaluate(() => document.querySelector('#panel').classList.add('hidden'))
await page.waitForTimeout(300)
await page.locator('#pet').screenshot({ path: `${OUT}/pet.png`, omitBackground: true, scale: 'device' })
console.log(`  ${OUT}/pet.png`)

await browser.close()

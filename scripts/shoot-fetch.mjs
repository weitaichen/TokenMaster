/** Drives the fetch button in the harness and captures the result. */
import { chromium } from 'playwright'
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 420, height: 640 }, deviceScaleFactor: 2 })
await page.goto('http://localhost:5199/preview.html', { waitUntil: 'networkidle' })
await page.waitForFunction(() => document.querySelector('.hp-pct')?.textContent !== '0%')
await page.addStyleTag({ content: '#log{display:none!important} body{background:#2c3a2c}' })

await page.evaluate(() => {
  document.querySelector('#panel').classList.remove('hidden')
  document.querySelector('.settings-button').click()
})
await page.waitForTimeout(300)

const before = await page.evaluate(() => ({
  sessionPct: document.querySelector('.in-session-pct').value,
  weeklyPct: document.querySelector('.in-weekly-pct').value,
  sessionReset: document.querySelector('.in-session-reset').value,
}))
console.log('按鈕前:', JSON.stringify(before))

await page.evaluate(() => document.querySelector('.settings-fetch-button').click())
await page.waitForTimeout(600)

const after = await page.evaluate(() => ({
  sessionPct: document.querySelector('.in-session-pct').value,
  weeklyPct: document.querySelector('.in-weekly-pct').value,
  sessionReset: document.querySelector('.in-session-reset').value,
  weeklyDay: document.querySelector('.in-weekly-day').value,
  weeklyReset: document.querySelector('.in-weekly-reset').value,
  note: document.querySelector('.settings-fetch-note').textContent,
  noteClass: document.querySelector('.settings-fetch-note').className,
  calls: (window.previewCalls || []).slice(-1),
}))
console.log('按鈕後:', JSON.stringify(after, null, 1))
await page.locator('#panel .panel').screenshot({ path: 'docs/panel-settings.png', scale: 'device' })
await browser.close()

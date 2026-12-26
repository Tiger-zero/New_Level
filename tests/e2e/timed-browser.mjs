import { chromium } from 'playwright-core'

// The first suite of each parallel group pays the cold start cost. Node's
// bootstrap timestamp precedes evaluation of the entry module and its imports.
export async function launchTimedBrowser(suite) {
  const bootstrap = performance.nodeTiming.bootstrapComplete
  const start = performance.now()
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const ready = performance.now()
  async function closeBrowser() {
    const end = performance.now()
    await browser.close()
    const closed = performance.now()
    console.log(`Browser timing ${suite} (ms) node=${Math.round(bootstrap)} modules=${Math.round(start - bootstrap)}` +
      ` chromium.launch=${Math.round(ready - start)} cases=${Math.round(end - ready)} close=${Math.round(closed - end)}`)
  }
  return { browser, closeBrowser }
}

// waitForFunction tests the return value before awaiting it, so even a
// Promise resolving to false ends the poll. Await each browser check first.
export async function waitForAsync(page, predicate, arg, timeout = 8000) {
  let timer
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Browser check timed out after ${timeout}ms: ${predicate}`)), timeout)
  })
  try {
    while (!await Promise.race([page.evaluate(predicate, arg), expired])) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  } finally {
    clearTimeout(timer)
  }
}

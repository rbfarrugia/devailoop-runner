// Reads one JSON document on stdin, { variants: [{ html }], timeoutMs }, and writes one JSON line on stdout for
// each variant: { index, png } (base64) or { index, error }. Runs in a container with no network, so the page
// can fetch nothing, and with JavaScript off, so the HTML is only laid out, never run.
import { chromium } from 'playwright-core';

const VIEWPORT = { width: 1280, height: 800 };
// One very tall page must not fill the output or the time of the others.
const MAX_HEIGHT = 4000;

async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/** Runs `work` and rejects after `ms`, so a variant that hangs costs its time and no more. */
function within(ms, work) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`took longer than ${ms / 1000} seconds`)), ms);
  });
  return Promise.race([work(), limit]).finally(() => clearTimeout(timer));
}

const { variants, timeoutMs } = await readInput();
// The container's own isolation (no network, no capabilities, read-only, not root) is the sandbox: Chromium's
// own needs user namespaces, which the container's system-call filter refuses.
const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  for (const [index, variant] of variants.entries()) {
    const context = await browser.newContext({ viewport: VIEWPORT, javaScriptEnabled: false, offline: true });
    try {
      const png = await within(timeoutMs, async () => {
        const page = await context.newPage();
        await page.route('**/*', (route) => route.abort());
        await page.setContent(variant.html, { waitUntil: 'load', timeout: timeoutMs });
        const box = await page
          .locator('html')
          .boundingBox({ timeout: 2000 })
          .catch(() => null);
        const height = Math.min(Math.max(Math.ceil(box?.height ?? VIEWPORT.height), VIEWPORT.height), MAX_HEIGHT);
        const clip = { x: 0, y: 0, width: VIEWPORT.width, height };
        return (await page.screenshot({ type: 'png', fullPage: true, clip, timeout: timeoutMs })).toString('base64');
      });
      process.stdout.write(`${JSON.stringify({ index, png })}\n`);
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ index, error: String(error?.message ?? error).split('\n')[0] })}\n`);
    } finally {
      await context.close().catch(() => {});
    }
  }
} finally {
  await browser.close().catch(() => {});
}

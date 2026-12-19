/**
 * Renders `public/og.png` — the card every link to this registry unfurls as.
 *
 * ⚠️ THE OUTPUT IS COMMITTED, AND THIS SCRIPT IS NOT PART OF THE BUILD. It
 * needs a browser, and putting Playwright in the deploy path to produce a file
 * that changes twice a year is a poor trade. Run it by hand when the card's
 * wording or the brand mark changes:
 *
 *   pnpm --filter @calimero-network/registry-frontend og
 *
 * ⚠️ IT IS A PNG, NOT THE SVG THE PAGE ITSELF WOULD USE. Slack, iMessage,
 * WhatsApp, LinkedIn and X all decline to render an SVG as `og:image` — a
 * vector card is a card nobody sees. 1200×630 is the size every one of them
 * crops from, and the safe area is the middle ~1080×510: X shows this at a
 * 2:1 ratio, so anything within ~60px of the top or bottom edge can be cut.
 *
 * The logo and the fonts are read from the app's own assets rather than
 * redrawn or fetched, and the colours are the light (default) theme's tokens
 * from index.css (brand book v1.5), so the card cannot drift from the site.
 */
import { chromium } from '@playwright/test';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const out = resolve(root, 'public/og.png');

const readB64 = rel => readFileSync(resolve(root, rel)).toString('base64');

const logoUrl = `data:image/svg+xml;base64,${readB64('src/assets/brand/calimero-logo-black.svg')}`;

// The site's own faces, from the same files it self-hosts — inlined so the
// card cannot fall back to a system font while a request is in flight.
const face = (family, file, weight) => `@font-face {
  font-family: '${family}';
  src: url(data:font/woff2;base64,${readB64(`public/fonts/${file}`)}) format('woff2');
  font-weight: ${weight};
}`;

const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      ${face('Power Grotesk', 'powerGrotesk/PowerGrotesk-Heavy.woff2', 900)}
      ${face('Inter Tight', 'interTight/InterTight-latin.woff2', '100 900')}
      ${face('JetBrains Mono', 'jetbrainsMono/JetBrainsMono-latin.woff2', '400 800')}

      * { margin: 0; padding: 0; box-sizing: border-box; }
      body {
        width: 1200px;
        height: 630px;
        /* Brand book v1.5, light (the default): paper ground, ink, blue. */
        background: #f6f6f2;
        font-family: 'Inter Tight', system-ui, sans-serif;
        color: #131215;
        overflow: hidden;
      }

      .frame { height: 100%; padding: 70px 80px; display: flex; flex-direction: column; }

      /* RegistryMark's lockup: the logo, a hairline, the product label. */
      .mark { display: flex; align-items: center; gap: 18px; }
      .mark img { height: 44px; display: block; }
      .mark span {
        border-left: 1px solid #8a8a83;
        padding: 6px 0 6px 18px;
        font-weight: 500;
        font-size: 24px;
        line-height: 1;
      }

      /* The brand book's h1: Power Grotesk Heavy, sentence case, one blue
         phrase at the end. */
      h1 {
        margin-top: auto;
        font-family: 'Power Grotesk', 'Inter Tight', sans-serif;
        font-weight: 900;
        font-size: 72px;
        line-height: 1.04;
        letter-spacing: -0.01em;
        max-width: 1060px;
      }
      h1 em { font-style: normal; color: #2b6be4; }

      p {
        margin-top: 22px;
        font-size: 26px;
        line-height: 1.4;
        color: #3d3d38;
        max-width: 900px;
      }

      .foot { margin-top: 36px; display: flex; align-items: center; gap: 14px; }
      .tag {
        display: inline-flex;
        align-items: center;
        border: 1px solid #d8d8d0;
        background: #ffffff;
        border-radius: 999px;
        padding: 10px 18px;
        font-size: 18px;
        font-weight: 500;
      }
      .url { margin-left: auto; font-size: 20px; color: #6a6a64; }
    </style>
  </head>
  <body>
    <div class="frame">
      <div class="mark">
        <img src="${logoUrl}" alt="Calimero" />
        <span>App Registry</span>
      </div>

      <h1>Signed apps for Calimero, <em>checked twice.</em></h1>
      <p>
        Calimero is the confidential compute platform. Every app here is
        checked on upload, then again by the node that installs it.
      </p>

      <div class="foot">
        <span class="tag">Signed .mpk bundles</span>
        <span class="tag">Open source</span>
        <span class="url">apps.calimero.network</span>
      </div>
    </div>
  </body>
</html>`;

mkdirSync(dirname(out), { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: 1200, height: 630 },
  deviceScaleFactor: 1,
});
await page.setContent(html, { waitUntil: 'load' });
// Without this the card can screenshot in the fallback face: the faces are
// decoded asynchronously even from a data: URL, and the metrics differ enough
// to reflow the headline.
await page.evaluate(() => document.fonts.ready);
await page.screenshot({ path: out });
await browser.close();

console.log(`wrote ${out}`);

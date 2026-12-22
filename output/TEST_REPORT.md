# Drug Assist — DrugFinder end-to-end test (2026-12-18)

## Setup
- Partner key created: label "DrugFinder Demo", refSlug `drugfinder`, key `da_f9c3cd74a95326f82ff4ed4247bff47c5e0bc86f3a89d024`
  (created live via `POST /api/ogplus/drugs/api-keys`, not a hand-made fixture)
- Two ad campaigns created live via `POST /api/ogplus/drugs/ad-campaigns`:
  - id 5: refSlug `drugfinder`, "DrugFinder" banner (partner-specific)
  - id 6: refSlug null (house ad), "Aurelis Therapeutics" banner
- Banner images: generated and saved to `images/drugfinder-ad-banner.svg` and
  `images/house-pharma-ad-banner.svg`, uploaded via the new
  `POST /ad-campaigns/upload-image` endpoint to real blob storage.
- `index.html` in the DrugFinder demo site (`C:\Users\Shubham Barick\Downloads\DrugFinder\DrugFinder`)
  updated to embed the real key and a `data-api` override pointing at the local
  backend (`http://localhost:3001/...`) instead of production.
- DrugFinder running locally: `http://localhost:5173` (Vite dev server)
- ogtrack-backend running locally: `http://localhost:3001`
- superapp-backend (Drug Assist pages) running locally: `http://localhost:3000`

## Scenario 1 — `/list` call (what the widget does on page load)
`GET /api/ogplus/drugs/list` with the new key's `x-api-key`:
- Response `refSlug`: `"drugfinder"` ✅ (correctly resolved from the key)
- Each drug's `url`: `http://localhost:3000/medications/<slug>` ✅ (points at local
  Drug Assist site, not production — confirms the widget will build
  `...?ref=drugfinder` links correctly via `content.js`'s `tagRef()`)

## Scenario 2 — partner referral (`scenario1-partner-ref-accupril.html`)
`GET http://localhost:3000/medications/accupril?ref=drugfinder`
- "DrugFinder" banner appears in **both** `data-cobrand-slot="drug-page-top"` and
  `"drug-page-bottom"` ✅ (same creative in both slots, as designed)
- Right rail (`class="rail"`) absent from the page ✅ (hidden for a matched partner)
- Banner image is the uploaded DrugFinder SVG, title text "Save on this
  prescription with DrugFinder" ✅

## Scenario 3 — no referral (`scenario2-no-ref-accupril.html`)
`GET http://localhost:3000/medications/accupril` (no `?ref=`)
- "Aurelis Therapeutics" house-ad banner appears in both top and bottom slots ✅
- Right rail present (count: 1) ✅ (Google-ad rail stays visible with no referral)

## Scenario 4 — unknown/stale referral (`scenario3-unknown-ref-accupril.html`)
`GET http://localhost:3000/medications/accupril?ref=unknownpartner`
- Falls back to the same house ad as Scenario 3, rail visible ✅ (confirms an
  unmatched `ref` degrades to the house pool instead of breaking the page)

## Result: all 4 scenarios pass.

## Update (after live click-through found 2 real bugs)

You tested the live DrugFinder page yourself and got the house ad instead of the
DrugFinder ad, with a cropped/wrong-looking logo. Both were real bugs, now fixed:

1. **Wrong banner shown.** `index.html`'s `<script src="https://drug-assist-lens-widget.vercel.app/drugassist-widget.js">`
   was pointing at an already-deployed public copy of the widget that **predates**
   this session's `refSlug`/`tagRef()` changes (confirmed: 0 matches for either
   string in that deployed file, vs 15 in the locally-built one). So it never added
   `?ref=drugfinder` to the link — the page correctly fell back to the house ad,
   because it genuinely never received a ref. Fixed for local testing by pointing
   `src` at the local, fixed widget instead: `http://localhost:3001/widget/drugassist-widget.js`.
   (The public Vercel deployment still needs re-deploying with the updated
   `drug-assist-lens/widget/drugassist-widget.js` for this to work outside local testing.)
2. **Logo not filling the slot.** The page's `.cobrand-logo img` CSS caps the image
   at 140×28px — it's a compact logo mark; the kicker/title text renders separately
   as real HTML (visible as plain text in your screenshot, e.g. "SPONSORED" /
   "Patient assistance program available"). My test images were full 728×90 banners
   with text drawn into the image itself — wrong shape for this slot. Replaced both
   with proper 112×56 logo-mark SVGs (`images/drugfinder-logo.svg`,
   `images/aurelis-logo.svg`) and re-patched both campaigns to use them.

Re-verified after both fixes: `?ref=drugfinder` → DrugFinder banner (4 matches),
no ref → Aurelis house ad (2 matches) — same as before, now with the real widget
and correctly-shaped logos.

## Update 2 — real bug found: hover popup never showed at all

Root cause: `helmet()` (applied globally in `server.js`) sets
`Cross-Origin-Resource-Policy: same-origin` on every response by default. This
is enforced by the **browser**, independently of CORS — so even though `/list`
already had `Access-Control-Allow-Origin: *`, the browser was still blocking
DrugFinder (`localhost:5173`) from reading the response from ogtrack-backend
(`localhost:3001`). The widget's fetch silently failed, no drug data ever
loaded, so there was nothing to match against any text on the page — no
underline, no popup, ever. This was invisible to every curl-based test I'd run
up to this point, since curl doesn't enforce browser security policies at all.

Fixed by explicitly overriding the header back to `cross-origin` on the two
routes that are genuinely meant to be loaded across origins:
- `GET /api/:slug/drugs/list` (`allowCrossOriginRead` middleware, `src/routes/drugs.js`)
- `GET /widget/*` (`setHeaders` on the static mount, `src/server.js`)

Confirmed via curl with an `Origin` header that both routes now return
`Cross-Origin-Resource-Policy: cross-origin` instead of `same-origin`.

## Update 3 — real bug found: banner shows broken image icon, logo area too small

Root cause: `superapp-backend`'s own `helmet()` call doesn't disable Content-Security-
Policy, so it still applies helmet's **default CSP**, which includes
`img-src 'self' data:` — only same-origin images and `data:` URIs are allowed. The ad
banner is an `<img src="https://ogtrackstorage.blob.core.windows.net/...">` — a
different origin — so the browser silently refused to load it (broken-image icon +
alt text, exactly what the screenshot showed), even though the blob itself serves
correctly with a proper `Content-Type: image/svg+xml` (confirmed via curl).

Fixed by extending `helmet()`'s CSP directives in `superapp-backend/server.js` to
allow `https://ogtrackstorage.blob.core.windows.net` specifically in `img-src`,
rather than relaxing it wide open.

Restarted (after your explicit approval) and confirmed: `Content-Security-Policy`
now reads `img-src 'self' data: https://ogtrackstorage.blob.core.windows.net` on
the live medication page. (First attempt crashed the server with "duplicate
directive img-src" — `getDefaultDirectives()`'s key is the string `'img-src'`, not
camelCase `imgSrc`; fixed and confirmed clean restart.)

On "not covering the top half full": once the image actually renders, re-assess —
`.cobrand-logo img` is capped at `max-height: 28px; max-width: 140px` by the existing
template CSS (a small logo mark, not a full banner), so it will show as a compact
logo next to the real HTML kicker/title text, not fill the whole dark strip. If that
still looks too small/cramped once it renders, that's a CSS sizing tweak in
`templates/drugPage.js`/`diagnosisPage.js`, separate from this CSP bug.

## Update 4 — redesign: the uploaded image is now the ENTIRE ad creative

Misread the brief earlier: the small-logo-plus-separate-HTML-text layout was wrong.
The intent is a single full banner image (text, button, branding all baked into
one image by the advertiser) filling the whole slot — like a real ad network
creative, not a composed logo+text+button widget.

Changed in both `templates/drugPage.js` and `templates/diagnosisPage.js`:
- `renderCobrand()` now renders just `<a class="cobrand"><img src="banner.imageUrl"></a>` —
  the whole slot is one clickable image, `linkUrl` wraps it, `companyName` is the
  `alt` text only. Removed the old logo-box/kicker/title/button sub-markup and its
  now-dead CSS (`.cobrand-logo`, `.cobrand-text`, `.cobrand-btn`, `.cobrand-sample`,
  mobile overrides for all of them).
- `.cobrand` CSS simplified to a clipped frame (`max-width:1648px; overflow:hidden`)
  with `.cobrand img { width:100%; height:auto }` — the image's own design and
  aspect ratio drive how it looks, nothing composed around it.

Test images replaced with full 1648×140 banner creatives (`images/drugfinder-full-banner.svg`,
`images/aurelis-full-banner.svg`) matching the "whole thing is the ad" style, uploaded
via the same endpoint, campaigns re-patched. Re-verified: markup is now a single
`<img>` per slot, no leftover logo-box/text/button wrapper — confirmed in
`scenario1-fullcreative-partner.html`.

## Update 5 — banner too tall ("thick") on real page

Feedback on the full-creative banner (Update 4): correct design, but visually too
tall/thick on the rendered page.

Fix:
- `.cobrand img` in both `templates/drugPage.js` and `templates/diagnosisPage.js`
  given `max-height: 90px; object-fit: cover;` — caps the rendered height regardless
  of the uploaded creative's native size, cropping (not squishing/distorting) if the
  image is taller than that.
- Regenerated the test creatives at 1648×90 (down from 1648×140):
  `images/drugfinder-full-banner.svg`, `images/aurelis-full-banner.svg`.
- Re-uploaded both via `POST /ad-campaigns/upload-image`, re-PATCHed campaigns
  id 5 and id 6 with the new `imageUrl`s, restarted superapp-backend.
- Re-verified via `GET /medications/omeprazole?ref=drugfinder`: response now
  references the new slim image blob and carries `max-height: 90px;` in its
  `<style>` — saved to `scenario1-fullcreative-partner-slim.html`.

Separately: the user asked why `http://localhost:3000` (the bare root, no path)
shows a blank page with the text "Cookie has been set with SameSite=Lax!" — that's
pre-existing leftover debug code in `superapp-backend/server.js`:
```js
app.get('/', (req, res) => {
  res.cookie('testCookie', {...});
  res.send('Cookie has been set with SameSite=Lax!');
});
```
It predates this session (not something introduced by any change here) and is
unrelated to Drug Assist — the real pages are `/medications/:slug` and
`/diagnosis/:slug`, server-rendered directly by this backend; there's no real
"Drug Assist homepage" route in this backend at all (presumably that lives in the
separate `drugassist-frontend` React app, which isn't running locally). Not changed
— flagging it, since it looks like forgotten test code rather than intentional
behavior.

## What I could NOT do
This session has no browser-automation/screenshot tool available, so I could not
literally hover over a drug name on the live DrugFinder page, click it, and capture
a visual screenshot of the result. What's verified above is the real server-side
HTTP chain the browser would trigger (same endpoints, same data, same HTML the
browser would render) — not a picture of it rendered in a browser window.

To see it visually yourself right now:
1. Open http://localhost:5173 in your own browser (DrugFinder demo, already running).
2. Open the 3 saved `.html` files in this `output/` folder directly in a browser —
   they're the exact raw HTML superapp-backend returned for each scenario above.

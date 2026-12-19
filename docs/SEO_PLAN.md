# Get2Fly SEO and route pages: work plan

Branch: `seo-routes` (never pushed to `main`; merge by the owner after checking the Cloudflare preview).

## 1. Search appearance (Google logo, titles, sitelinks)
- Square icons from the globe and plane mark: `/favicon-48x48.png`, `/favicon-96x96.png`, `/apple-touch-icon.png`, `/site.webmanifest`; `/logo.png` stays the full brand logo.
- Every HTML page gets icon, apple-touch-icon and manifest links, a unique title and description, Open Graph tags and a canonical link. `admin.html` gets `noindex`.
- Homepage title: "Get2Fly | Book Cheap Flights & Compare Airline Tickets Online"; description 150 to 160 characters, retail wording only.
- Homepage JSON-LD: Organization (name, URL, logo) and WebSite (no SearchAction: the search has no URL pattern). Social links are added when the real accounts exist.
- Main navigation: Flights, Popular Routes, Manage Booking, Why Get2Fly, How It Works, FAQ, Contact, plus a link to `/flights/`. Terms, Privacy and Refund stay in the footer only.

## 2. Crawling
- `robots.txt`: allow Googlebot and the AI search crawlers (OAI-SearchBot, Claude-SearchBot, PerplexityBot); block only `/admin.html` and `/api/`; point to the sitemap.
- `sitemap.xml`: homepage, About, Contact, Terms, Privacy, Refund, `/flights/` and every route page. Each `lastmod` is the real last-change date from git.
- `_headers`: correct content types for the manifest and sitemap, nothing that blocks crawlers.
- `404.html`: styled page with links to Home and `/flights/`. Without it Cloudflare Pages answers unknown addresses with the homepage and status 200 (a soft 404).

## 3. Route pages (45 including the hub)
- Folder structure: `/flights/<origin>-to-<destination>/index.html`, linked and canonical with a trailing slash. Hub: `/flights/`.
- Routes: Gulf to Dhaka (7: BAH, RUH, DXB, DOH, JED, KWI, MCT); BAH, DXB, RUH to Delhi, Mumbai, Lahore, Karachi, Kathmandu (15); Europe to Asia and Maldives (22 from the agreed list).
- Each page: unique title and description, Open Graph, canonical, H1, route facts card (airport names and codes copied from `airports.json`, approximate non-stop flying time from the distance, no prices or schedules), travel tips, four route FAQs with FAQPage JSON-LD, BreadcrumbList JSON-LD, Related Routes block (4 to 6 links), and a "Search Flights" button.
- Pre-fill: new `/route-prefill.js` (one script tag added to `index.html`) reads `/?from=BAH&to=DAC`, fills the existing search form and scrolls to it. No existing search, auth or booking code is edited.
- All references on route pages are root-relative (`/css/...`, `/airports.json`).
- Retail wording only: no B2B, wholesale, agency or corporate wording on the new pages.

## 4. Technical polish
- Width and height on every `<img>`, `loading="lazy"` below the fold, `fetchpriority="high"` on the header logo, a preload for the hero map.
- All route text, H1s, airport names and FAQs are plain HTML (not added by JavaScript).
- Final report: missing alt text, duplicate titles or H1s, broken relative paths.

## Not touched
Supabase auth, Duffel booking flow, Stripe payment code, `airports.json`, pricing logic.

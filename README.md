# NACA Tract Map – Northern California

A free, public map of NACA Priority Areas and Eligible Areas in 48 counties of Northern and Central California.
Type a ZIP code, a city or a street address and the map shows every census tract around it, colored by its
FFIEC 2026 income percentage, on a street map. Tap a tract for its number, GEOID, income percentage and what
it means under NACA's rules.

**Live map:** https://rrryankov-cell.github.io/naca-map/

## What the colors mean

| Color | Tract median family income % (FFIEC) | NACA term | Meaning |
|---|---|---|---|
| Green | above 0, at or below 80% | Priority Area | Priority Rate for every NACA member |
| Blue | above 80% through 100% | Eligible Area | Members at or below the area median get the Priority Rate; higher-income members can buy at NACA's standard rate |
| Gray | above 100% | — | Members at or below 120% of the area median can buy here (Priority Rate at or below 100%, standard rate above 100% through 120%); above 120%, NACA can't be used here |
| Orange | missing | — | The FFIEC publishes no income figure for the tract; members at or below 120% of the area median can still buy here |

Rules come from NACA's Qualification Workbook, version 26.6, printed pages 22, 24–25 and 31–32 (checked December 12, 2026):
https://www.naca.com/wp-content/uploads/2025/09/Qualification-Workbook-26.6-052726.pdf
Household income at or below 120% of the area median can buy in any tract of the metro area; above 120%, only in
green and blue tracts. The 120% is an income limit, not a tract color. The workbook's rate chart (page 25) has no row
for income above 100% through 120% in a tract above 100%; its text allows the purchase and gives the Priority Rate only
at or below 100% or in Priority Areas, so the map shows the standard rate there and asks the visitor to confirm it.
NACA's area eligibility page (https://www.naca.com/area-eligibility/) defines Priority Members (income at or below the
area median) and tells members to confirm each address in the FFIEC geocoder; it does not state the 80/100/120% limits.
The FFIEC recalculates tract incomes every five years; rebuild the map when its 2027 file is released.
This is an unofficial tool, not affiliated with NACA or the FFIEC. Confirm any property's census tract in the
FFIEC geocoder (https://geomap.ffiec.gov/ffiecgeomap/) and with a NACA counselor before signing a purchase contract.

## How it works

Plain static files, no server code, no accounts, no cookies. Visits are counted with GoatCounter (see below).

- `index.html`, `app.js`, `app.css`: the page.
- `data/overview.json`: all 3,651 tracts, simplified, for zoomed-out views.
- `data/county/<fips>.json`: full-detail tracts for each county, loaded as you zoom in.
- `data/zips.json`, `data/zip/*.json`: ZIP code areas (Census ZCTAs) and the tracts each one overlaps.
- `data/places.json`: cities and communities and the tracts each one overlaps.
- `data/borders.json`, `data/meta.json`: county borders, metro areas, counts.
- `vendor/`: MapLibre GL JS 5.24.1 (BSD-3-Clause). `fonts/`: Open Sans glyphs (Apache 2.0) for the backup map.

Street map tiles come from OpenFreeMap (free, no key). If it cannot be reached, the page falls back to
OpenStreetMap's standard tiles. As you type, address suggestions come from Photon (Komoot's free OpenStreetMap
search service, which receives the typed text and the map's general area rounded to about 10 km), and cities and ZIP
codes are suggested from the site's own data. The address you pick is located
by the U.S. Census Bureau's public geocoder, which also returns the census tract; if the Census Bureau has no match,
the map uses the suggestion's OpenStreetMap location and says so.

## Visit counts and usage stats

The page counts visits with GoatCounter (dashboard: https://nacamap.goatcounter.com, free, no cookies). A small
function in `app.js` sends the hits itself instead of loading GoatCounter's script, so nothing outside this list
leaves the page:

- the page view: path `/naca-map`, screen width, and the referring site (origin and path, never its query string);
- one event per action, named from coarse places only. Searches: `search/zip/<zip>`, `search/city/<county>/<city>`,
  `search/address/<county>` (also `coords`, `geoid`, `street`, `approx`, `osm-fallback`), the result color
  `band/<name>`, and how the search started, `input/<typed|picked-...|link|example>`. Tools: `tool/radius-6mi`,
  `tool/copy-link`, `tool/about`, `map/tap-tract/<county>`. Links out: `out/<site>`. Problems: `search/not-found/...`,
  `search/outside/address`, `error/<what>`.
- home features, by name only: `homes/list`, `homes/filters`, `filter/<beds|price|city|hoa|...>` (which filter was used,
  never its value), `homes/sort-<key>`, `homes/view-<confirmed|verify>`, `search/save`, `search/load`, `search/reset`,
  `search/copy-link`, `search/opened-filter-link`, `center/<gps|address|map>`, `income/set`, `homes/check`.

Search text, addresses, coordinates, tract numbers, the page's `?q=` link, filter values, centers, income ranges,
saved-search names and notes are never sent. GoatCounter's public counter answers for any event name (for example
`/counter/search%2Fzip%2F94521.json`), so these counts are public; turn off "Allow adding visitor counts" in the
GoatCounter settings to make them private (the visit count on the site then disappears). Nothing is counted on
`localhost`. The visit count in the legend and on the About page comes from GoatCounter's public counter and stays
hidden until "Allow adding visitor counts on your website" is on in GoatCounter's settings. To stop counting your own
visits in a browser, open the site once with `#toggle-goatcounter` at the end of the address; open it again to undo.
A Home Screen shortcut keeps its own storage, so add the owner's shortcut from `?counting=off` (it stays in the
shortcut's address and switches counting off on every launch; `?counting=on` switches it back on).

## Homes for sale

Around Concord and Clayton the map shows homes for sale: small dots when zoomed out (from zoom 7.5), house icons from
zoom 12 (from zoom 9 when 250 or fewer homes match the filters) and prices from zoom 14 (12.5 when 80 or fewer match).
The first tap on a house shows its summary, and a second tap opens it on Zillow (the card also links to Zillow and
to a Redfin search). Tract cards list the homes for sale in that tract.

- Data: `data/listings.json`, written by `tools/20_fetch_listings.py` from RentCast's sale-listings API (active
  single-family, condo, townhouse, 2-4 unit and manufactured listings within 12 miles of Clayton City Hall). Each
  home is matched to its census tract with the site's own tract polygons. Agent phone numbers and emails are dropped.
- Schedule: `.github/workflows/listings.yml` runs every day at 12:23 UTC. Each run is one of two fetches:
  - a daily check (1 request): active listings listed in the last few days (RentCast's `daysOld`, at least 3 days and
    more after a gap, because RentCast publishes new listings 12-24 hours late), added to the last snapshot or
    updating it;
  - a full refresh (1 request per 500 listings, 3 today) about weekly: every active listing, so homes that sold, went
    pending or were withdrawn drop out. It waits while it would leave less than one request for each remaining day's
    check, and runs at once after a daily check that returned 500 listings (the most one request can).
  The count follows RentCast's billing period (it renews on the 12th, so the count resets at 00:00 UTC on the 13th)
  and stays under `LISTINGS_MONTHLY_CAP`: 45 by default, since RentCast's free plan includes 50 requests (about 42 a
  month are used). After upgrading to a paid RentCast plan, set the repository variable `LISTINGS_MONTHLY_CAP`
  (Settings > Secrets and variables > Actions > Variables) to a little under the plan's requests; once the budget
  covers a full refresh every remaining day, every run is a full refresh. `data/listings-usage.json` records the
  period's count, the last fetch of each kind and the last error. To fetch now, run the workflow by hand
  (Actions > Update homes for sale > Run workflow; mode `auto`, `new` or `full`); the cap still applies.
- Key: the repository secret `RENTCAST_API_KEY`. It is used only inside the workflow and never committed or printed.
- Fields: `lon, lat, price, beds, baths, sqft, lot, year, type, hoa, listed, dom, kind, address, office, tract, band,
  pct`, plus (from December 2026) `id, city, zip, status, seen` (RentCast's listing id, city, ZIP, status and
  last-seen date) and `prev, first` (the listing before this one if within a year, from RentCast's listing history;
  the date this map first saw the home, empty for homes already listed on December 16, 2026). `updated` is the last
  fetch of either kind, `full_updated` the last full refresh. The app reads fields by name, so older files still work.
- New listings: the app marks a home NEW for 21 days after its listing date (`listed`, RentCast's most recent listing
  date; `first` if that is missing), BACK when `prev` shows an earlier listing within a year, with a colored dot or a
  ringed house and a label on the map, a tag in the list and on tract cards, and a line on the home's card. The
  `new=3|7|14|21` filter (Listed / Newly listed) keeps only homes listed in that many days.
- A full refresh that comes back empty, or with fewer than 40% of the previous homes, is treated as a failure: the
  last snapshot stays published and `last_error` in `data/listings-usage.json` says why. An empty daily check is a
  normal quiet day.
- RentCast's sale listings have no garage, pool, pending or contingent information (status is only active or
  inactive), and HOA fees are often missing. The app treats those as unknown, never as a match.
- To change the area, edit `CENTER`, `CENTER_LABEL` and `RADIUS_MI` at the top of `tools/20_fetch_listings.py`.

## Home filters (for every visitor)

**Homes** in the top bar opens the list of homes for sale, and **Filters** next to it opens the filter editor from any screen
(map, list, a home's card); on screens under 400 px it shows only its icon. Every filter starts open, so a new visitor sees every
listed home. One evaluation in `app.js` (`evalHome`) drives the houses on the map, the price labels, the selected
marker, the list, the tract cards and every count.

- Filters: home type, bedrooms, bathrooms, highest price (with "also show homes above this price", labeled), city,
  tract color, distance from a center the visitor chooses (6, 10 or any miles; measured from each home's own
  coordinates, inclusive), HOA, enclosed garage spaces, pool, smallest lot and smallest home.
- Each enabled requirement is pass, fail or unknown. A known failure hides the home. Unknowns mark it "needs a check"
  (amber house). Two views: include those homes, marked, or "Confirmed only". When nothing is confirmed, the list
  says how many candidates need which details checked.
- On each home's card a visitor can record what they checked (garage spaces, pool, HOA, yard, notes, a link). These
  checks are used only by that visitor's filters.
- Saved searches: save, rename, load, update and delete; "Reset filters" returns to the open defaults; "Clear
  everything saved on this device" removes saved searches, filters, center, income ranges and checks.
- Center: "Use my location", a searched address ("Use as home-search center" on its card) or a tap on the map.
- Income range on tract cards: not entered by default; saved per FFIEC metro area and data year (for example
  `36084:2026`), so a range entered for one area never applies in another. It shows whether NACA can be used in that
  tract and at which rate (Workbook 26.6 rule), and is never a loan approval.
- Storage: browser `localStorage` only, keys `nacamap.filter.v1`, `nacamap.saved.v1`, `nacamap.center.v1`,
  `nacamap.income.v1`, `nacamap.checks.v1` and `nacamap.links.v1` (links already kept or turned down), separate from
  the visit-count opt-out key `skipgc`. Nothing is sent to any server or written to the shared listing file. Safari can
  erase site storage after about a week of Safari use without a visit, and a Home Screen icon keeps its own copy, so
  Saved searches offers "Copy backup", "Download backup file" and "Restore from a backup" (paste or file; restoring adds
  saved searches and checks, a newer check wins, and takes the backup's filters, center and income ranges).
- Checks are kept under RentCast's listing id (`id:<id>`) once the feed has one, found by address before that. A
  visitor can mark a home pending or sold; such homes are hidden unless the list's "Show them" is used.
- Links: "Copy link to these filters" gives, for example, `?homes=1&type=sf&beds=3&baths=1.5&max=650000&over=1`
  `&city=antioch,pittsburg&tract=g,b&dist=6&hoa=none&pool=none&garage=1&lot=5000&sqft=1400&new=7&view=confirmed&sort=new` (only the filters that
  are set). The center is added as `&c=lon,lat`, rounded to about 100 m, only if the visitor chooses it; income
  ranges and notes are never in links. Tract colors in links: `g` green, `b` blue, `x` gray, `n` no data.
- A link's filters apply to that visit only, with "Keep as my filters" and "Use my own filters". Changes during the
  visit stay in the address (so a reload or "Add to Home Screen" keeps them) and never overwrite the visitor's own
  filters. A link the device already kept or turned down is not applied again: the visitor's own filters show, with a
  one-time note offering the link's. The address always keeps `?counting=` and a link's settings, whatever is tapped.
- Whatever is in a link travels with it: GitHub Pages receives a link's settings as part of the page address.

## Data sources

- Income: FFIEC 2026 census file, field *Tract to MSA Income %* (published by the CFPB in `cfpb/hmda-platform`).
- Tract boundaries: U.S. Census Bureau 2025 TIGER/Line, trimmed at shorelines with TIGER area-water polygons.
- ZIP areas: Census Bureau 2020 ZIP Code Tabulation Areas and the ZCTA-to-tract relationship file.
- Cities and communities: Census Bureau 2025 TIGER/Line places.
- Street map: © OpenStreetMap contributors (ODbL), via OpenFreeMap / OpenMapTiles.
- Address suggestions: Photon by Komoot, from © OpenStreetMap contributors.
- Homes for sale: RentCast sale listings.

Coverage: every California county except San Luis Obispo, Kern, San Bernardino, Santa Barbara, Ventura,
Los Angeles, Orange, Riverside, San Diego and Imperial.

## Updating for a new FFIEC year

`tools/10_build_norcal.py` rebuilds everything in `data/` from the source files listed in its header, and
`tools/11_qa_norcal.py` checks the result against the raw FFIEC file. Replace the FFIEC file with the new year's,
run both, and publish the new `data/` folder.

Created by Ilya Yankov.

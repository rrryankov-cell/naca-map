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
| Gray | above 100% | — | Only members at or below the area median can use NACA here |
| Orange | missing | — | The FFIEC publishes no income figure for the tract |

Rules follow NACA's Qualification Workbook (version 26.6) and https://www.naca.com/area-eligibility/.
This is an unofficial tool, not affiliated with NACA or the FFIEC. Confirm any property's census tract in the
FFIEC geocoder (https://geomap.ffiec.gov/ffiecgeomap/) and with a NACA counselor before signing a purchase contract.

## How it works

Plain static files, no server code, no accounts, no cookies, no tracking.

- `index.html`, `app.js`, `app.css`: the page.
- `data/overview.json`: all 3,651 tracts, simplified, for zoomed-out views.
- `data/county/<fips>.json`: full-detail tracts for each county, loaded as you zoom in.
- `data/zips.json`, `data/zip/*.json`: ZIP code areas (Census ZCTAs) and the tracts each one overlaps.
- `data/places.json`: cities and communities and the tracts each one overlaps.
- `data/borders.json`, `data/meta.json`: county borders, metro areas, counts.
- `vendor/`: MapLibre GL JS 5.24.1 (BSD-3-Clause). `fonts/`: Open Sans glyphs (Apache 2.0) for the backup map.

Street map tiles come from OpenFreeMap (free, no key). If it cannot be reached, the page falls back to
OpenStreetMap's standard tiles. As you type, address suggestions come from Photon (Komoot's free OpenStreetMap
search service), and cities and ZIP codes are suggested from the site's own data. The address you pick is located
by the U.S. Census Bureau's public geocoder, which also returns the census tract; if the Census Bureau has no match,
the map uses the suggestion's OpenStreetMap location and says so.

## Data sources

- Income: FFIEC 2026 census file, field *Tract to MSA Income %* (published by the CFPB in `cfpb/hmda-platform`).
- Tract boundaries: U.S. Census Bureau 2025 TIGER/Line, trimmed at shorelines with TIGER area-water polygons.
- ZIP areas: Census Bureau 2020 ZIP Code Tabulation Areas and the ZCTA-to-tract relationship file.
- Cities and communities: Census Bureau 2025 TIGER/Line places.
- Street map: © OpenStreetMap contributors (ODbL), via OpenFreeMap / OpenMapTiles.
- Address suggestions: Photon by Komoot, from © OpenStreetMap contributors.

Coverage: every California county except San Luis Obispo, Kern, San Bernardino, Santa Barbara, Ventura,
Los Angeles, Orange, Riverside, San Diego and Imperial.

## Updating for a new FFIEC year

`tools/10_build_norcal.py` rebuilds everything in `data/` from the source files listed in its header, and
`tools/11_qa_norcal.py` checks the result against the raw FFIEC file. Replace the FFIEC file with the new year's,
run both, and publish the new `data/` folder.

Created by Ilya Yankov.

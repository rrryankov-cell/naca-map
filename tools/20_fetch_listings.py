#!/usr/bin/env python3
"""Fetch homes for sale from RentCast and write data/listings.json for the map.

Runs in GitHub Actions (.github/workflows/listings.yml). The RentCast API key comes only from the
RENTCAST_API_KEY environment variable, filled from a GitHub repository secret. It is never written
to a file or printed.

Area:   a circle of RADIUS_MI miles around Clayton City Hall (6000 Heritage Trail, Clayton, CA).
Two kinds of fetch:
  new   every day, 1 request: the active listings listed in the last few days (RentCast's daysOld; the
        window overlaps the previous check, because RentCast publishes new listings 12-24 hours late).
        They are added to the last snapshot, or update it.
  full  about weekly, 1 request per 500 listings (3 today): every active listing. Homes that sold, went
        pending or were withdrawn drop out here.
Budget: at most LISTINGS_MONTHLY_CAP RentCast requests per RentCast billing period (the free plan
        includes 50; after an upgrade, raise the repository variable LISTINGS_MONTHLY_CAP). The plan renews on the 12th, late in the day Pacific time, so the count resets
        at 00:00 UTC on the 13th. A full refresh is postponed if it would leave less than one request
        for each remaining day's check. A run that would go over the cap fetches nothing.
Dates:  `listed` is RentCast's listedDate (the most recent listing date; a relisting gets a new one),
        `prev` the listing before it if within a year (from RentCast's listing history), and `first`
        the date this site first saw the listing (empty for homes already listed when tracking began).

Usage:  python3 tools/20_fetch_listings.py SITE_DIR
Env:    RENTCAST_API_KEY       required to fetch
        FORCE=1                manual run: skip the once-a-day check (never the cap)
        MODE=auto|new|full     manual run: which fetch (default auto)
        LISTINGS_MONTHLY_CAP   optional, default 45
"""
import datetime as dt
import json
import math
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.rentcast.io/v1/listings/sale"
CENTER = (37.94255, -121.93665)            # latitude, longitude of Clayton City Hall (a public building)
CENTER_LABEL = "Clayton City Hall"
RADIUS_MI = 12
TYPES = "Single Family|Condo|Townhouse|Multi-Family|Manufactured"
PAGE = 500                                 # RentCast's maximum page size
MAX_PAGES = 6
DEFAULT_CAP = 45
PERIOD_START_DAY = 13                      # RentCast renews on the 12th (Pacific evening); count from 00:00 UTC on the 13th
MIN_HOURS = 12                             # at most one fetch per daily run (a manual run can override)
FULL_EVERY_DAYS = 7                        # full refresh at least this often (drops homes no longer for sale)
NEW_DAYS_MIN = 3                           # the daily check asks for listings this many days old or newer, more after a gap
NEW_DAYS_MAX = 30
PREV_WITHIN_DAYS = 365                     # an earlier listing this recent makes the current one a relisting
FIELDS = ["lon", "lat", "price", "beds", "baths", "sqft", "lot", "year", "type", "hoa", "listed", "dom",
          "kind", "address", "office", "tract", "band", "pct",
          "id", "city", "zip", "status", "seen",          # added Dec 2026; the app reads fields by name
          "prev", "first"]                                # added Dec 16, 2026: relisting date, first seen by this site
MIN_KEEP_SHARE = 0.4                       # a refresh with fewer than 40% of the previous homes is treated as a failure


class FetchError(Exception):
    pass


# ---------------------------------------------------------------- site data: tracts

def decode_line(s):
    """Decode one ring of the site's polyline encoding (precision 5, longitude first)."""
    i = x = y = 0
    out = []
    while i < len(s):
        for axis in (0, 1):
            shift = result = 0
            while True:
                b = ord(s[i]) - 63
                i += 1
                result |= (b & 31) << shift
                shift += 5
                if b < 32:
                    break
            d = ~(result >> 1) if result & 1 else result >> 1
            if axis == 0:
                x += d
            else:
                y += d
        out.append((x / 1e5, y / 1e5))
    return out


def in_ring(lon, lat, ring):
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i]
        xj, yj = ring[j]
        if (yi > lat) != (yj > lat) and lon < (xj - xi) * (lat - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def miles(lat1, lon1, lat2, lon2):
    r = 3958.7613
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def area_bbox():
    dlat = RADIUS_MI / 69.05
    dlon = RADIUS_MI / (69.17 * math.cos(math.radians(CENTER[0])))
    return CENTER[1] - dlon, CENTER[0] - dlat, CENTER[1] + dlon, CENTER[0] + dlat


def load_tracts(site):
    """Tracts of the counties that overlap the listings area: list of (geoid, band, pct, bbox, polygons)."""
    meta = json.load(open(os.path.join(site, "data", "meta.json"), encoding="utf-8"))
    w, s, e, n = area_bbox()
    tracts = []
    for fips, c in sorted(meta["counties"].items()):
        b = c.get("bbox")
        if not b or b[0] > e or b[2] < w or b[1] > n or b[3] < s:
            continue
        for row in json.load(open(os.path.join(site, "data", "county", fips + ".json"), encoding="utf-8")):
            polys = [[decode_line(ring) for ring in poly] for poly in row[7]]
            xs = [p[0] for poly in polys for p in poly[0]]
            ys = [p[1] for poly in polys for p in poly[0]]
            tracts.append((row[0], row[3], row[2], (min(xs), min(ys), max(xs), max(ys)), polys))
    return tracts


def find_tract(tracts, lon, lat):
    for gid, band, pct, bb, polys in tracts:
        if not (bb[0] <= lon <= bb[2] and bb[1] <= lat <= bb[3]):
            continue
        for poly in polys:
            if in_ring(lon, lat, poly[0]) and not any(in_ring(lon, lat, hole) for hole in poly[1:]):
                return gid, band, pct
    return "", None, None


# ---------------------------------------------------------------- budget

def parse_time(s):
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None
    except ValueError:
        return None


def period_bounds(now):
    """Start and end of the billing period that contains `now` (UTC), each at 00:00 on PERIOD_START_DAY."""
    if now.day >= PERIOD_START_DAY:
        y, m = now.year, now.month
    else:
        y, m = (now.year, now.month - 1) if now.month > 1 else (now.year - 1, 12)
    start = dt.datetime(y, m, PERIOD_START_DAY, tzinfo=dt.timezone.utc)
    end = dt.datetime(y + (m == 12), m % 12 + 1, PERIOD_START_DAY, tzinfo=dt.timezone.utc)
    return start, end


def decide(usage, now, cap, force, mode="auto", have_ids=True):
    """Return (kind, note, usage): kind is "full", "new" or None (skip this run), under the billing-period cap.

    The daily check costs 1 request. A full refresh costs last_pages requests (3 for about 1,000-1,500 homes) and
    runs about weekly, or right away when there is no snapshot with listing ids yet, or after a daily check that
    hit the page limit. It waits while it would leave less than one request for each remaining day's check.
    When the budget covers a full refresh on every remaining day (a paid plan with a higher cap, or spare requests
    at the end of a period), every run is a full refresh."""
    start, end = period_bounds(now)
    period = start.strftime("%Y-%m-%d")
    usage = dict(usage or {})
    usage.pop("month", None)
    if usage.get("period") != period:
        usage.update(period=period, requests=0)
    usage["cap"] = cap
    remaining = cap - int(usage.get("requests") or 0)
    full_cost = max(1, int(usage.get("last_pages") or 3))
    budget = f"{usage['requests']} of {cap} requests used in the billing period that began {period}"
    tries = [t for t in (parse_time(usage.get("last_fetch")), parse_time(usage.get("last_attempt"))) if t]
    last = max(tries) if tries else None             # a failed attempt counts as a try: at most one a day
    if not force and last:
        hours = (now - last).total_seconds() / 3600
        if hours < MIN_HOURS:
            return None, f"last try {hours:.0f} hours ago; the listings are checked once a day", usage
    last_full = parse_time(usage.get("last_full") or (usage.get("last_fetch") if not usage.get("last_mode") else None))
    full_due = (not have_ids or not last_full or bool(usage.get("full_due"))
                or (now - last_full).total_seconds() >= (FULL_EVERY_DAYS * 24 - 3) * 3600)   # 3 h: GitHub starts late
    runs_left = max(1, math.ceil((end - now).total_seconds() / 86400))           # daily runs left, this one included
    daily_full = remaining >= full_cost * runs_left      # a paid plan (or spare budget late in the period): everything, daily
    note = ""
    if mode == "new" and have_ids:
        kind = "new"
    elif mode == "full" or not have_ids:
        kind = "full"
    elif (full_due or daily_full) and remaining >= full_cost + runs_left - 1:
        kind = "full"
    else:
        kind = "new"
        if full_due:
            note = "the weekly full refresh waits so every remaining day keeps its check"
    if kind == "full" and remaining < full_cost:
        if mode == "full" or not have_ids:
            return None, f"a full refresh needs {full_cost} requests and the budget is nearly used ({budget})", usage
        kind = "new"
    if remaining < 1:
        return None, f"budget used ({budget})", usage
    return kind, note, usage


# ---------------------------------------------------------------- RentCast

def request_page(key, offset, opener, total=False, days_old=None):
    q = {"latitude": CENTER[0], "longitude": CENTER[1], "radius": RADIUS_MI, "status": "Active",
         "propertyType": TYPES, "limit": PAGE, "offset": offset}
    if days_old:
        q["daysOld"] = days_old                    # listed on the market at most this many days ago
    if total:
        q["includeTotalCount"] = "true"
    url = API + "?" + urllib.parse.urlencode(q, safe="|", quote_via=urllib.parse.quote)
    req = urllib.request.Request(url, headers={"Accept": "application/json", "X-Api-Key": key,
                                               "User-Agent": "naca-map-listings/1.0"})
    try:
        with opener(req, timeout=60) as r:
            body = r.read().decode("utf-8")
            hdr = {k.lower(): v for k, v in r.headers.items()}
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        try:
            msg = json.loads(text).get("message") or text[:200]
        except ValueError:
            msg = text[:200]
        raise FetchError(f"RentCast answered {e.code}: {msg}")
    except urllib.error.URLError as e:
        raise FetchError(f"could not reach RentCast: {e.reason}")
    data = json.loads(body)
    if not isinstance(data, list):
        raise FetchError("unexpected answer from RentCast (not a list of listings)")
    return data, hdr


def num(v, nd=None):
    if v is None or v == "":
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if nd is None:
        return int(round(f))
    f = round(f, nd)
    return int(f) if f == int(f) else f


def day(s):
    try:
        return dt.date.fromisoformat(str(s or "")[:10])
    except ValueError:
        return None


def prev_listing(x):
    """The most recent earlier sale listing of the same home within PREV_WITHIN_DAYS, from RentCast's listing
    history (keys are listing dates). Empty when there is none, so a home back on the market can be told apart."""
    cur, hist = day(x.get("listedDate")), x.get("history")
    if not cur or not isinstance(hist, dict):
        return ""
    best = None
    for k, v in hist.items():
        d = day(k) or (day(v.get("listedDate")) if isinstance(v, dict) else None)
        if isinstance(v, dict) and v.get("event") not in (None, "", "Sale Listing"):
            continue
        if d and d < cur and (cur - d).days <= PREV_WITHIN_DAYS and (best is None or d > best):
            best = d
    return best.isoformat() if best else ""


def to_row(x, tracts):
    lat, lon = num(x.get("latitude"), 5), num(x.get("longitude"), 5)
    price = num(x.get("price"))
    if lat is None or lon is None or not price or price <= 0:
        return None
    if miles(CENTER[0], CENTER[1], lat, lon) > RADIUS_MI + 0.25:
        return None
    gid, band, pct = find_tract(tracts, lon, lat)
    addr = (x.get("formattedAddress") or ", ".join(p for p in (x.get("addressLine1"), x.get("city"),
            ((x.get("state") or "") + " " + (x.get("zipCode") or "")).strip()) if p)).strip()
    kind = x.get("listingType") or ""
    return [lon, lat, price, num(x.get("bedrooms"), 1), num(x.get("bathrooms"), 1), num(x.get("squareFootage")),
            num(x.get("lotSize")), num(x.get("yearBuilt")), x.get("propertyType") or "",
            num((x.get("hoa") or {}).get("fee")), (x.get("listedDate") or "")[:10], num(x.get("daysOnMarket")),
            "" if kind == "Standard" else kind, addr, ((x.get("listingOffice") or {}).get("name") or "").strip(),
            gid, band, pct,
            x.get("id") or "", (x.get("city") or "").strip(), (x.get("zipCode") or "").strip(),
            x.get("status") or "", (x.get("lastSeenDate") or "")[:10],
            prev_listing(x), None]                 # first: filled in main() from the previous snapshot


I_ADDR, I_ID, I_FIRST = FIELDS.index("address"), FIELDS.index("id"), FIELDS.index("first")


def row_keys(r):
    """Keys that identify the same home across snapshots: RentCast's id, and the address as a fallback."""
    k = []
    if r[I_ID]:
        k.append("id:" + str(r[I_ID]))
    if r[I_ADDR]:
        k.append("a:" + str(r[I_ADDR]).lower())
    return k


def fetch_new(key, cap, usage, opener, days_old, sleep=time.sleep):
    """The daily check: one request for listings listed in the last days_old days. Counts the request in usage."""
    attempt = 0
    while True:
        if usage["requests"] >= cap:
            raise FetchError(f"stopped at the cap of {cap} requests for this billing period; the previous listings are kept")
        attempt += 1
        usage["requests"] += 1
        try:
            data, _ = request_page(key, 0, opener, days_old=days_old)
            return data
        except FetchError as e:
            retry = any(f" {c}:" in str(e) for c in (429, 500, 502, 503, 504)) or "could not reach" in str(e)
            if not retry or attempt >= 2 or usage["requests"] >= cap:
                raise
            sleep(3)


def fetch_all(key, cap, usage, opener, sleep=time.sleep):
    """Fetch every page; returns (listings, pages_needed). Counts every request in usage."""
    out, offset, pages_needed, done = [], 0, None, 0
    for page in range(MAX_PAGES):
        if usage["requests"] >= cap:
            raise FetchError(f"stopped at the cap of {cap} requests for this billing period; the previous listings are kept")
        attempt = 0
        while True:
            attempt += 1
            usage["requests"] += 1
            try:
                data, hdr = request_page(key, offset, opener, total=(page == 0))
                break
            except FetchError as e:
                retry = any(f" {c}:" in str(e) for c in (429, 500, 502, 503, 504)) or "could not reach" in str(e)
                if not retry or attempt >= 2 or usage["requests"] >= cap:
                    raise
                sleep(3)
        if page == 0:
            try:
                total = int(hdr.get("x-total-count", ""))
                pages_needed = min(MAX_PAGES, max(1, math.ceil(total / PAGE)))
            except ValueError:
                pages_needed = None
            if pages_needed and usage["requests"] + pages_needed - 1 > cap:
                usage["last_pages"] = pages_needed
                raise FetchError(f"{total} listings need {pages_needed} requests, more than this billing period's remaining budget")
        out.extend(data)
        done += 1
        if len(data) < PAGE:
            break
        offset += PAGE
        if done == MAX_PAGES:
            print(f"Note: stopped after {MAX_PAGES} pages ({len(out)} listings); some listings in the area are not included.")
        sleep(0.3)
    return out, (pages_needed or done)


# ---------------------------------------------------------------- main

def load_json(path, default):
    try:
        return json.load(open(path, encoding="utf-8"))
    except (OSError, ValueError):
        return default


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
        f.write("\n")
    os.replace(tmp, path)


def snapshot_rows(snap):
    """The rows of a saved snapshot in today's field order; fields an older file lacks are empty."""
    f = snap.get("fields") or []
    return [[dict(zip(f, r)).get(k) for k in FIELDS] for r in (snap.get("rows") or []) if isinstance(r, list)]


def main(argv, env=None, opener=urllib.request.urlopen, now=None, sleep=time.sleep):
    env = os.environ if env is None else env
    site = argv[1] if len(argv) > 1 else "."
    key = (env.get("RENTCAST_API_KEY") or "").strip()
    force = (env.get("FORCE") or "").lower() in ("1", "true", "yes")
    mode = (env.get("MODE") or "auto").strip().lower()
    mode = mode if mode in ("auto", "new", "full") else "auto"
    cap = int(env.get("LISTINGS_MONTHLY_CAP") or DEFAULT_CAP)
    now = now or dt.datetime.now(dt.timezone.utc)
    usage_path = os.path.join(site, "data", "listings-usage.json")
    out_path = os.path.join(site, "data", "listings.json")

    if not key:
        print("No RENTCAST_API_KEY secret yet, so nothing was fetched. Add it under the repository's "
              "Settings > Secrets and variables > Actions.")
        return 1 if force else 0
    prev = load_json(out_path, {})
    prev_rows = snapshot_rows(prev)
    have_ids = "id" in (prev.get("fields") or []) and any(r[I_ID] for r in prev_rows)
    usage0 = load_json(usage_path, {})
    if not usage0.get("last_full") and prev.get("rows"):
        usage0["last_full"] = prev.get("full_updated") or prev.get("updated")   # files from before the daily check
    kind, note, usage = decide(usage0, now, cap, force, mode, have_ids)
    if not kind:
        print("Skipping this run:", note)
        return 0
    if note:
        print("Note:", note)

    tracts = load_tracts(site)
    stamp, today = now.strftime("%Y-%m-%dT%H:%M:%SZ"), now.strftime("%Y-%m-%d")
    pages = days_old = None
    try:
        if kind == "full":
            raw, pages = fetch_all(key, cap, usage, opener, sleep)
        else:
            last_ok = parse_time(usage.get("last_fetch"))
            gap = (now - last_ok).total_seconds() / 86400 if last_ok else NEW_DAYS_MAX
            days_old = min(NEW_DAYS_MAX, max(NEW_DAYS_MIN, math.ceil(gap) + 2))   # overlap: RentCast publishes 12-24 h late
            raw = fetch_new(key, cap, usage, opener, days_old, sleep)
    except FetchError as e:
        usage["last_error"] = f"{stamp} {e}"
        usage["last_attempt"] = stamp
        write_json(usage_path, usage)
        print("Listings were not updated:", e)
        print(f"Requests used this billing period (began {usage['period']}): {usage['requests']} of {cap}")
        return 1

    fresh, seen = [], set()
    for x in sorted(raw, key=lambda x: x.get("listedDate") or "", reverse=True):
        r = to_row(x, tracts)
        if not r:
            continue
        k = r[I_ADDR].lower()
        if k in seen:
            continue
        seen.add(k)
        fresh.append(r)
    old = {}
    for r in prev_rows:
        for k in row_keys(r):
            old.setdefault(k, r)

    def carry(r):
        """Keep the date this site first saw the home; today for a home it hasn't seen. True if the home is new here."""
        o = next((old[k] for k in row_keys(r) if k in old), None)
        r[I_FIRST] = o[I_FIRST] if o is not None else today
        return o is None

    if kind == "full":
        rows, prev_n = fresh, len(prev_rows)
        if not rows or (prev_n >= 100 and len(rows) < prev_n * MIN_KEEP_SHARE):
            why = (f"RentCast returned {len(rows)} homes (the last snapshot had {prev_n}); "
                   "kept the last snapshot instead of publishing an apparently empty market")
            usage["last_error"] = f"{stamp} {why}"
            usage["last_attempt"] = stamp
            write_json(usage_path, usage)
            print("Listings were not updated:", why)
            return 1
        added = sum(1 for r in rows if carry(r))
        full_stamp = stamp
    else:
        rows, at, added = [list(r) for r in prev_rows], {}, 0
        for i, r in enumerate(rows):
            for k in row_keys(r):
                at.setdefault(k, i)
        for r in fresh:
            i = next((at[k] for k in row_keys(r) if k in at), None)
            if carry(r) or i is None:
                added += 1
                rows.append(r)
                for k in row_keys(r):
                    at.setdefault(k, len(rows) - 1)
            else:
                rows[i] = r                        # newer details (price, status, dates) of a home already listed here
        full_stamp = prev.get("full_updated") or prev.get("updated") or ""
        if len(raw) >= PAGE:
            usage["full_due"] = True
            print(f"Note: the daily check returned {len(raw)} listings, the most one request can; a full refresh follows.")
    rows.sort(key=lambda r: (str(r[I_ADDR]).lower(), r[2]))
    write_json(out_path, {
        "v": 1, "updated": stamp, "full_updated": full_stamp, "source": "RentCast",
        "area": {"label": f"within {RADIUS_MI} miles of {CENTER_LABEL}", "center": [CENTER[1], CENTER[0]], "radius_mi": RADIUS_MI},
        "fields": FIELDS, "rows": rows})
    usage.update(last_fetch=stamp, last_attempt=stamp, last_count=len(rows), last_error=None, last_mode=kind, last_added=added)
    if kind == "full":
        usage.update(last_full=stamp, last_pages=pages)
        usage.pop("full_due", None)
        usage.pop("last_window", None)
    else:
        usage["last_window"] = days_old
    write_json(usage_path, usage)
    spent = f"Requests used this billing period (began {usage['period']}): {usage['requests']} of {cap}."
    if kind == "full":
        in_tract = sum(1 for r in rows if r[FIELDS.index("tract")])
        print(f"Full refresh: saved {len(rows)} homes for sale ({in_tract} matched to a census tract, {added} not on the map before) "
              f"from {len(raw)} RentCast listings in {pages} request(s). {spent}")
    else:
        print(f"Daily check: {len(raw)} active listing(s) listed in the last {days_old} days; {added} added to the map, "
              f"{len(fresh) - added} already on it (details updated). {len(rows)} homes in all. {spent}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

/* NACA Tract Map – Northern California.
   A static site: no server code, no accounts, no cookies.
   Data: FFIEC 2026 census file; U.S. Census Bureau 2025 TIGER/Line tracts and 2020 ZCTAs.
   Street map: OpenFreeMap (OpenStreetMap data). Address lookup: U.S. Census Bureau geocoder.
   Visit counts: GoatCounter, sent by the small function below (never search text, addresses or coordinates). */
(function () {
  'use strict';

  var CFG = {
    styleUrl: 'https://tiles.openfreemap.org/styles/positron',
    osmTiles: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    geocoder: 'https://geocoding.geo.census.gov/geocoder/geographies/onelineaddress',
    suggestUrl: 'https://photon.komoot.io/api/',
    suggestBbox: '-124.6,35.6,-117.6,42.1',
    coverage: [[-124.45, 35.75], [-117.75, 42.05]],
    maxBounds: [[-129.5, 32.5], [-112.5, 44.5]],
    detailZoom: 8.4,
    labelZoom: 11.2,
    homesZoom: 12,
    homesPriceZoom: 14,
    newDays: 21,                       /* a home is marked new for 3 weeks after its listing date */
    newColor: '#c026d3',
    nacaUrl: 'https://www.naca.com/area-eligibility/',
    workbookUrl: 'https://www.naca.com/wp-content/uploads/2025/09/Qualification-Workbook-26.6-052726.pdf',   /* NACA Qualification Workbook 26.6 */
    ffiecUrl: 'https://geomap.ffiec.gov/ffiecgeomap/',
    statsUrl: 'https://nacamap.goatcounter.com/count',
    counterUrl: 'https://nacamap.goatcounter.com/counter/'
  };
  var BASE = location.origin + location.pathname.replace(/[^/]*$/, '');

  var BANDS = {
    1: { label: 'Priority Area', short: '80% or below', color: '#16a34a', ink: '#0b5a2a',
      meaning: 'Every NACA member gets the Priority Rate here, whatever the household income.' },
    2: { label: 'Eligible Area', short: 'above 80% to 100%', color: '#2b7de9', ink: '#123f8a',
      meaning: 'Members whose household income is at or below the area median get the Priority Rate here. Higher-income members can buy here at NACA’s standard rate.' },
    3: { label: 'Above 100%', short: 'above 100%', color: '#9aa0a6', ink: '#474b50',
      meaning: 'Members whose household income is at or below 120% of the area median can buy here: at or below 100% gets the Priority Rate, above 100% through 120% gets NACA’s standard rate. Above 120%, NACA can’t be used here.' },
    0: { label: 'No income data', short: 'no FFIEC figure', color: '#f5871f', ink: '#8a4700',
      meaning: 'The FFIEC publishes no income figure for this tract (often a park, airport, campus or prison). Members whose household income is at or below 120% of the area median can still buy here (Priority Rate at or below 100%). Otherwise, ask your NACA counselor.' }
  };
  var ORDER = [1, 2, 3, 0];
  var COLOR = ['match', ['get', 'b'], 1, BANDS[1].color, 2, BANDS[2].color, 3, BANDS[3].color, BANDS[0].color];
  var INK = ['match', ['get', 'b'], 1, BANDS[1].ink, 2, BANDS[2].ink, 3, BANDS[3].ink, BANDS[0].ink];

  var map = null, META = null, ZIPS = null, PLACES = null;
  var fallback = false, FONT = ['Noto Sans Bold'];
  var overviewById = new Map(), tractById = new Map();
  var loaded = new Set(), pending = new Map(), zipOutlines = {};
  var detailFC = { type: 'FeatureCollection', features: [] };
  var labelFC = { type: 'FeatureCollection', features: [] };
  var overviewFC = { type: 'FeatureCollection', features: [] };
  var visible = { 1: true, 2: true, 3: true, 0: true };
  var selectedId = null, pinMarker = null, pinLL = null, radiusMi = 0, mainView = null;
  var resolveReady, ready = new Promise(function (r) { resolveReady = r; });

  /* ------------------------------------------------------------ helpers */
  function $(id) { return document.getElementById(id); }
  function h(tag, attrs) {
    var e = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k === 'svg') e.innerHTML = v;            /* static icon markup only */
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) add(e, arguments[i]);
    return e;
  }
  function add(e, kid) {
    if (kid == null || kid === false) return;
    if (Array.isArray(kid)) { kid.forEach(function (k) { add(e, k); }); return; }
    e.appendChild(typeof kid === 'string' ? document.createTextNode(kid) : kid);
  }
  function fmtPct(p) { return p == null ? 'no data' : p.toFixed(2) + '%'; }
  function fmtShare(s) { return s >= 0.995 ? 'all' : (s < 0.01 ? '<1%' : Math.round(s * 100) + '%'); }
  function tractName(id) {
    var t = id.slice(5), a = parseInt(t.slice(0, 4), 10), b = t.slice(4);
    return b === '00' ? String(a) : a + '.' + b;
  }
  function money(n) { return '$' + Number(n).toLocaleString('en-US'); }
  function fetchJSON(url) {
    return fetch(url).then(function (r) { if (!r.ok) throw new Error(url + ' ' + r.status); return r.json(); });
  }
  function decodeLine(s) {
    var i = 0, x = 0, y = 0, out = [], b, sh, r;
    while (i < s.length) {
      sh = 0; r = 0;
      do { b = s.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32);
      x += (r & 1) ? ~(r >> 1) : (r >> 1);
      sh = 0; r = 0;
      do { b = s.charCodeAt(i++) - 63; r |= (b & 31) << sh; sh += 5; } while (b >= 32);
      y += (r & 1) ? ~(r >> 1) : (r >> 1);
      out.push([x / 1e5, y / 1e5]);
    }
    return out;
  }
  function decode(s) {
    var out = decodeLine(s), a = out[0], z = out[out.length - 1];
    if (a && (a[0] !== z[0] || a[1] !== z[1])) out.push([a[0], a[1]]);
    return out;
  }
  function geomOf(polys) {
    var p = polys.map(function (rings) { return rings.map(decode); });
    return p.length === 1 ? { type: 'Polygon', coordinates: p[0] } : { type: 'MultiPolygon', coordinates: p };
  }
  function polysOf(geom) { return geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates; }
  function bboxOf(geom) {
    var w = 180, s = 90, e = -180, n = -90;
    polysOf(geom).forEach(function (p) { p[0].forEach(function (c) {
      if (c[0] < w) w = c[0]; if (c[0] > e) e = c[0]; if (c[1] < s) s = c[1]; if (c[1] > n) n = c[1];
    }); });
    return [w, s, e, n];
  }
  function areaOf(geom) {
    var a = 0;
    polysOf(geom).forEach(function (p) {
      var r = p[0];
      for (var i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] - r[i][0]) * (r[j][1] + r[i][1]);
    });
    return Math.abs(a / 2);
  }
  function inRing(x, y, r) {
    var inside = false;
    for (var i = 0, j = r.length - 1; i < r.length; j = i++) {
      var xi = r[i][0], yi = r[i][1], xj = r[j][0], yj = r[j][1];
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  }
  function contains(geom, lon, lat) {
    return polysOf(geom).some(function (p) {
      if (!inRing(lon, lat, p[0])) return false;
      for (var k = 1; k < p.length; k++) if (inRing(lon, lat, p[k])) return false;
      return true;
    });
  }
  function setUrlQuery(q) { CUR_Q = q || ''; syncUrl(); }
  /* Every change of the address goes through here. It always keeps ?counting=… and a shared link's settings,
     so "Add to Home Screen" after any tap still carries them. */
  function syncUrl() {
    var p = CUR_Q ? ['q=' + encodeURIComponent(CUR_Q)] : [];
    var lu = LINKURL === 'live' ? { f: FS, c: CTR && CTR.src === 'link' ? CTR.ll : null } : LINKURL;
    if (lu) p = p.concat(filterParams(lu.f, lu.c));
    if (URLX.counting) p.push('counting=' + URLX.counting);
    try { history.replaceState(null, '', location.pathname + (p.length ? '?' + p.join('&') : '')); } catch (e) { /* ignore */ }
  }
  function linkFor(q) { return BASE + '?q=' + encodeURIComponent(q); }
  function copyText(text, btn) {
    var done = function () { var t = btn.textContent; btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = t; }, 1600); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () { window.prompt('Copy this:', text); });
    } else { window.prompt('Copy this:', text); }
  }

  /* ------------------------------------------------------------ visit counting (GoatCounter)
     Each hit carries only: this page's path or an event name built from a county, city or ZIP name,
     the screen width and the referring site. Never the search text, an address, coordinates or the ?q= link. */
  var GC = { path: location.pathname.replace(/index\.html$/, '').replace(/\/+$/, '') || '/', once: {} };
  function gcLocal() {
    if (window.NACA_GC_ALLOW_LOCAL) return false;                     /* set only by the test scripts */
    return location.protocol === 'file:' ||
      /(^localhost$|\.localhost$|^127\.|^10\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^0\.0\.0\.0$|^\[::1\]$)/.test(location.hostname);
  }
  function gcSkipped() {
    if (gcLocal()) return true;
    try { return localStorage.getItem('skipgc') === 't'; } catch (e) { return false; }
  }
  function gcSend(d) {
    try {
      if (gcSkipped()) return;
      d.s = window.screen ? window.screen.width : '';
      if (navigator.webdriver) d.b = 153;                              /* GoatCounter's own bot flag */
      d.rnd = Math.random().toString(36).slice(2, 7);
      var url = CFG.statsUrl + '?' + Object.keys(d).filter(function (k) { return d[k] !== '' && d[k] != null; })
        .map(function (k) { return k + '=' + encodeURIComponent(d[k]); }).join('&');
      if (navigator.sendBeacon && navigator.sendBeacon(url)) return;
      new Image().src = url;
    } catch (e) { /* counting must never get in the way of the map */ }
  }
  function track(name, title, once) {
    if (once) { if (GC.once[name]) return; GC.once[name] = 1; }
    gcSend({ p: name, t: title || name, e: 'true' });
  }
  function slug(s) {
    s = String(s || '').toLowerCase();
    if (s.normalize) s = s.normalize('NFD').replace(/[̀-ͯ]/g, '');
    return s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }
  function gcPageview() {
    var r = '';
    try {
      if (document.referrer) {
        var u = new URL(document.referrer);
        if (u.origin !== location.origin) r = u.origin + u.pathname;   /* the referring site, never its query string */
      }
    } catch (e) { /* ignore */ }
    var send = function () { gcSend({ p: GC.path, t: 'NACA Tract Map', r: r }); };
    if (!('visibilityState' in document) || document.visibilityState === 'visible') { send(); return; }
    var f = function () {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', f);
      send();
    };
    document.addEventListener('visibilitychange', f);
  }
  function showVisits() {
    var els = document.querySelectorAll('[data-visits]');
    if (!els.length || !window.fetch || gcLocal()) return;
    fetch(CFG.counterUrl + encodeURIComponent(GC.path) + '.json').then(function (r) {
      if (!r.ok) throw new Error('counter ' + r.status);
      return r.json();
    }).then(function (d) {
      var n = String((d && (d.count || d.count_unique)) || '').trim(), num = parseInt(n.replace(/\D/g, ''), 10);
      if (!num) return;
      Array.prototype.forEach.call(els, function (el) { el.textContent = n + (num === 1 ? ' visit' : ' visits'); el.hidden = false; });
    }).catch(function () { /* counter switched off in GoatCounter or unreachable: stay hidden */ });
  }
  /* The site owner opens the page with #toggle-goatcounter to stop (or restart) counting his own visits. */
  function gcToggle() {
    if (location.hash !== '#toggle-goatcounter') return '';
    var off;
    try {
      off = localStorage.getItem('skipgc') !== 't';
      if (off) localStorage.setItem('skipgc', 't'); else localStorage.removeItem('skipgc');
    } catch (e) { return ''; }
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
    return off ? 'off' : 'on';
  }
  var INPUT_TITLE = { typed: 'Search typed and submitted', link: 'Opened from a shared link', example: 'Example search tapped',
    'picked-address': 'Address picked from suggestions', 'picked-street': 'Street picked from suggestions',
    'picked-city': 'City picked from suggestions', 'picked-zip': 'ZIP code picked from suggestions' };
  var EV_TITLE = { 'search/address': 'Address search', 'search/geoid': 'Tract number search', 'search/coords': 'Coordinates search',
    'search/street': 'Street picked without a house number', 'search/approx': 'House number not matched, street location used',
    'search/osm-fallback': 'Census geocoder missed, OpenStreetMap location used' };
  function trackTract(t, ev) {
    if (!ev) return;
    var cn = META.counties[t.c].name;
    if (ev === 'tap') { track('map/tap-tract/' + slug(cn), 'Tract tapped on the map · ' + cn + ' County'); return; }
    if (ev === 'list') { track('tool/list-tract', 'Tract opened from a ZIP or city list'); return; }
    track(ev + '/' + slug(cn), (EV_TITLE[ev] || ev) + ' · ' + cn + ' County');
    track('band/' + slug(BANDS[t.b].label), 'Search result: ' + BANDS[t.b].label);
  }

  /* ------------------------------------------------------------ panel */
  function openPanel(node) {
    HOMES.cardFor = -1;
    var body = $('panel-body');
    body.replaceChildren(node);
    $('panel').classList.remove('tall');
    $('panel').hidden = false;
    document.body.classList.add('has-panel');
    $('panel-body').scrollTop = 0;
  }
  function closePanel() {
    $('panel').hidden = true;
    document.body.classList.remove('has-panel');
    setSelected(null); clearPin(); clearRadius(); clearZip(); selHome(-1);
    mainView = null; PICK = false; setUrlQuery('');
  }
  function busy(text) { openPanel(h('div', { class: 'busy' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), text)); }
  function message(title, text, extra) {
    openPanel(h('div', { class: 'msg' }, h('h3', { text: title }), h('p', { text: text }), extra || null));
  }
  function pads() {
    var narrow = window.innerWidth < 700;
    var top = $('top').getBoundingClientRect().bottom + 12;
    if (narrow && !$('legend').classList.contains('closed')) top = Math.max(top, $('legend').getBoundingClientRect().bottom + 12);
    var p = { top: top, bottom: 40, left: 40, right: 60 };
    var panel = $('panel');
    if (!panel.hidden) {
      var r = panel.getBoundingClientRect();
      if (narrow) p.bottom = Math.max(40, window.innerHeight - r.top + 12);
      else p.left = r.right + 20;
    }
    if (!narrow && panel.hidden) p.left = 40;
    var maxV = Math.max(0, window.innerHeight - 120), maxH = Math.max(0, window.innerWidth - 80);
    if (p.top + p.bottom > maxV) { var k = maxV / (p.top + p.bottom); p.top *= k; p.bottom *= k; }
    if (p.left + p.right > maxH) { var k2 = maxH / (p.left + p.right); p.left *= k2; p.right *= k2; }
    return p;
  }
  function fitTo(b, maxZoom) {
    map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: pads(), maxZoom: maxZoom || 14, duration: 700 });
  }
  function flyTo(ll, zoom) {
    var p = pads();
    map.easeTo({ center: ll, zoom: zoom, offset: [(p.left - p.right) / 2, (p.top - p.bottom) / 2], duration: 700 });
  }
  function ensureVisible(ll) {
    var p = pads(), pt = map.project(ll);
    if (pt.x < p.left || pt.x > window.innerWidth - p.right || pt.y < p.top || pt.y > window.innerHeight - p.bottom) {
      flyTo(ll, map.getZoom());
    }
  }

  /* ------------------------------------------------------------ data */
  function buildOverview(rows) {
    rows.forEach(function (r) {
      overviewById.set(r[0], { p: r[1], b: r[2] });
      if (r[3].length) overviewFC.features.push({ type: 'Feature', properties: { id: r[0], b: r[2], c: r[0].slice(2, 5) }, geometry: geomOf(r[3]) });
    });
  }
  function ensureCounty(c) {
    if (loaded.has(c)) return Promise.resolve();
    if (pending.has(c)) return pending.get(c);
    var pr = fetchJSON('data/county/' + c + '.json').then(function (rows) {
      rows.forEach(function (r) {
        var geom = geomOf(r[7]);
        var t = { id: r[0], t: r[1], p: r[2], b: r[3], pl: r[4], m: r[5], c: c, lp: r[6], geom: geom, bbox: bboxOf(geom) };
        tractById.set(t.id, t);
        detailFC.features.push({ type: 'Feature', properties: { id: t.id, b: t.b }, geometry: geom });
        labelFC.features.push({ type: 'Feature', properties: { id: t.id, b: t.b, t: t.t, pc: fmtPct(t.p), k: -areaOf(geom) },
          geometry: { type: 'Point', coordinates: t.lp } });
      });
      loaded.add(c); pending.delete(c);
      refreshSoon();
    }, function (err) { pending.delete(c); throw err; });
    pending.set(c, pr);
    return pr;
  }
  var refreshQueued = false;
  function refreshSoon() {
    if (refreshQueued || !map) return;
    refreshQueued = true;
    requestAnimationFrame(function () {
      refreshQueued = false;
      if (!map.getSource('detail')) return;
      map.getSource('detail').setData(detailFC);
      map.getSource('labels').setData(labelFC);
      applyFilters();
    });
  }
  function countiesIn(w, s, e, n) {
    return Object.keys(META.counties).filter(function (c) {
      var b = META.counties[c].bbox;
      return b && b[0] <= e && b[2] >= w && b[1] <= n && b[3] >= s;
    });
  }
  function loadVisible() {
    if (!map || !META || map.getZoom() < CFG.detailZoom) return;
    var b = map.getBounds();
    countiesIn(b.getWest(), b.getSouth(), b.getEast(), b.getNorth()).forEach(function (c) { ensureCounty(c).catch(function () {}); });
  }
  function loadZips() { return ZIPS ? Promise.resolve(ZIPS) : fetchJSON('data/zips.json').then(function (z) { ZIPS = z; return z; }); }
  function loadPlaces() { return PLACES ? Promise.resolve(PLACES) : fetchJSON('data/places.json').then(function (p) { PLACES = p; return p; }); }

  /* ------------------------------------------------------------ map */
  function fallbackStyle() {
    fallback = true; FONT = ['OpenSansBold'];
    return {
      version: 8, glyphs: BASE + 'fonts/{fontstack}/{range}.pbf',
      sources: { osm: { type: 'raster', tiles: [CFG.osmTiles], tileSize: 256, maxzoom: 19,
        attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors' } },
      layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#f2efe9' } }, { id: 'osm', type: 'raster', source: 'osm' }]
    };
  }
  function loadStyle() {
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 9000);
    return fetch(CFG.styleUrl, ctl ? { signal: ctl.signal } : {}).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw new Error('style ' + r.status);
      return r.json();
    }).catch(function () { clearTimeout(timer); return fallbackStyle(); });
  }
  function fillOpacity() {
    var k = fallback ? 0.8 : 1;
    var at = function (pri, std, nod) { return ['*', k, ['match', ['get', 'b'], 3, std, 0, nod, pri]]; };
    return ['interpolate', ['linear'], ['zoom'], 6, at(0.62, 0.45, 0.62), 11, at(0.46, 0.34, 0.5), 15, at(0.34, 0.25, 0.4), 17, at(0.26, 0.2, 0.32)];
  }
  function addLayers() {
    var layers = map.getStyle().layers;
    var firstRoad = (layers.find(function (l) { return /^(tunnel|bridge|road|highway|aeroway|railway)/.test(l.id); }) || {}).id;
    var firstSym = (layers.find(function (l) { return l.type === 'symbol'; }) || {}).id;
    var empty = { type: 'FeatureCollection', features: [] };
    map.addSource('over', { type: 'geojson', data: overviewFC, tolerance: 0.6 });
    map.addSource('detail', { type: 'geojson', data: detailFC, tolerance: 0.3 });
    map.addSource('labels', { type: 'geojson', data: labelFC });
    map.addSource('borders', { type: 'geojson', data: empty });
    map.addSource('clabels', { type: 'geojson', data: empty });
    map.addSource('zip', { type: 'geojson', data: empty });
    map.addSource('ring', { type: 'geojson', data: empty });

    var sel = ['==', ['get', 'id'], ''];
    map.addLayer({ id: 'over-fill', type: 'fill', source: 'over', paint: { 'fill-color': COLOR, 'fill-opacity': fillOpacity() } }, firstRoad);
    map.addLayer({ id: 'tract-fill', type: 'fill', source: 'detail', paint: { 'fill-color': COLOR, 'fill-opacity': fillOpacity() } }, firstRoad);
    map.addLayer({ id: 'sel-fill', type: 'fill', source: 'detail', filter: sel, paint: { 'fill-color': COLOR, 'fill-opacity': 0.28 } }, firstRoad);
    map.addLayer({ id: 'over-line', type: 'line', source: 'over', paint: {
      'line-color': '#2f3b46', 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.15, 8, 0.4, 10, 0.7],
      'line-opacity': ['interpolate', ['linear'], ['zoom'], 5, 0.35, 9, 0.6] } }, firstSym);
    map.addLayer({ id: 'tract-line', type: 'line', source: 'detail', layout: { 'line-join': 'round' }, paint: {
      'line-color': '#2f3b46', 'line-width': ['interpolate', ['linear'], ['zoom'], 7, 0.3, 10, 0.7, 13, 1.3, 16, 2.2],
      'line-opacity': ['interpolate', ['linear'], ['zoom'], 7, 0.45, 11, 0.65, 14, 0.8] } }, firstSym);
    map.addLayer({ id: 'county-line', type: 'line', source: 'borders', layout: { 'line-join': 'round' }, paint: {
      'line-color': '#4b5563', 'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.7, 10, 1.4, 14, 2.2],
      'line-dasharray': [4, 2.5], 'line-opacity': 0.75 } }, firstSym);
    map.addLayer({ id: 'zip-halo', type: 'line', source: 'zip', paint: { 'line-color': '#ffffff', 'line-width': 5.5, 'line-opacity': 0.85 } }, firstSym);
    map.addLayer({ id: 'zip-line', type: 'line', source: 'zip', paint: { 'line-color': '#7c3aed', 'line-width': 2.6, 'line-dasharray': [2.2, 1.4] } }, firstSym);
    map.addLayer({ id: 'ring-halo', type: 'line', source: 'ring', paint: { 'line-color': '#ffffff', 'line-width': 5, 'line-opacity': 0.85 } }, firstSym);
    map.addLayer({ id: 'ring-line', type: 'line', source: 'ring', paint: { 'line-color': '#111827', 'line-width': 2.2, 'line-dasharray': [3, 2.2] } }, firstSym);
    map.addLayer({ id: 'sel-line', type: 'line', source: 'detail', filter: sel, layout: { 'line-join': 'round' },
      paint: { 'line-color': '#111827', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 2.2, 14, 4] } }, firstSym);
    map.addLayer({ id: 'county-label', type: 'symbol', source: 'clabels', minzoom: 6.2, maxzoom: 10.5, layout: {
      'text-field': ['upcase', ['get', 'n']], 'text-font': FONT, 'text-size': ['interpolate', ['linear'], ['zoom'], 6.2, 9.5, 10, 12.5],
      'text-letter-spacing': 0.12, 'text-max-width': 8, 'text-padding': 6 },
      paint: { 'text-color': '#4b5563', 'text-halo-color': 'rgba(255,255,255,0.92)', 'text-halo-width': 1.6 } });
    map.addLayer({ id: 'ring-label', type: 'symbol', source: 'ring', layout: {
      'symbol-placement': 'line', 'symbol-spacing': 420, 'text-field': ['get', 'label'], 'text-font': FONT, 'text-size': 11,
      'text-letter-spacing': 0.12, 'text-offset': [0, -0.9], 'text-keep-upright': true },
      paint: { 'text-color': '#111827', 'text-halo-color': 'rgba(255,255,255,0.95)', 'text-halo-width': 1.6 } });
    map.addLayer({ id: 'tract-label', type: 'symbol', source: 'labels', minzoom: CFG.labelZoom, layout: {
      'text-field': ['format', ['get', 't'], {}, '\n', {}, ['get', 'pc'], { 'font-scale': 0.92 }],
      'text-font': FONT, 'text-size': ['interpolate', ['linear'], ['zoom'], CFG.labelZoom, 10.5, 14, 13, 17, 16],
      'text-line-height': 1.12, 'text-padding': 3, 'symbol-sort-key': ['get', 'k'] },
      paint: { 'text-color': INK, 'text-halo-color': 'rgba(255,255,255,0.96)', 'text-halo-width': 1.8 } });
    addHomeLayers();
    applyFilters();
  }
  function setF(id, f) { if (map && map.getLayer(id)) map.setFilter(id, f); }
  function applyFilters() {
    if (!map || !map.getLayer('over-fill')) return;
    var vis = ORDER.filter(function (b) { return visible[b]; });
    var band = ['in', ['get', 'b'], ['literal', vis]];
    var over = ['all', band, ['!', ['in', ['get', 'c'], ['literal', Array.from(loaded)]]]];
    setF('over-fill', over); setF('over-line', over);
    setF('tract-fill', band); setF('tract-line', band); setF('tract-label', band);
    /* Houses are not tied to the legend colors: the home filters (tract colors included) decide which houses show. */
  }
  function setSelected(id) {
    selectedId = id;
    if (!map) return;
    var f = ['==', ['get', 'id'], id || ''];
    setF('sel-line', f); setF('sel-fill', f);
  }
  function loadBorders() {
    fetchJSON('data/borders.json').then(function (d) {
      map.getSource('borders').setData({ type: 'FeatureCollection', features: d.lines.map(function (s) {
        return { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: decodeLine(s) } };
      }) });
      map.getSource('clabels').setData({ type: 'FeatureCollection', features: d.labels.map(function (l) {
        return { type: 'Feature', properties: { n: l[1] + ' County' }, geometry: { type: 'Point', coordinates: [l[2], l[3]] } };
      }) });
    }).catch(function () { /* borders are decoration only */ });
  }

  /* ------------------------------------------------------------ pin, ZIP outline, radius */
  var PIN_SVG = '<svg class="pin" viewBox="0 0 34 44" aria-hidden="true"><path d="M17 1.5C8.4 1.5 1.5 8.3 1.5 16.8 1.5 28.4 17 42.5 17 42.5S32.5 28.4 32.5 16.8C32.5 8.3 25.6 1.5 17 1.5Z" fill="#dc2626" stroke="#7f1d1d" stroke-width="2"/><circle cx="17" cy="16.5" r="5.6" fill="#fff"/></svg>';
  function placePin(ll) {
    clearPin();
    var el = h('div', { svg: PIN_SVG, 'aria-label': 'Searched location' });
    pinMarker = new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat(ll).addTo(map);
    pinLL = ll;
  }
  function clearPin() { if (pinMarker) pinMarker.remove(); pinMarker = null; pinLL = null; }
  function clearZip() { if (map && map.getSource('zip')) map.getSource('zip').setData({ type: 'FeatureCollection', features: [] }); }
  function drawZip(z) {
    var pre = z.slice(0, 3);
    var p = zipOutlines[pre] ? Promise.resolve(zipOutlines[pre]) : fetchJSON('data/zip/' + pre + '.json').then(function (d) { zipOutlines[pre] = d; return d; });
    return p.then(function (d) {
      if (!d[z]) return;
      map.getSource('zip').setData({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: geomOf(d[z]) }] });
    }).catch(function () {});
  }
  function ringCoords(c, mi) {
    var R = 6371008.8, d = mi * 1609.344 / R, lon0 = c[0] * Math.PI / 180, lat0 = c[1] * Math.PI / 180, out = [];
    for (var i = 0; i <= 192; i++) {
      var br = i / 192 * 2 * Math.PI;
      var lat = Math.asin(Math.sin(lat0) * Math.cos(d) + Math.cos(lat0) * Math.sin(d) * Math.cos(br));
      var lon = lon0 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(lat0), Math.cos(d) - Math.sin(lat0) * Math.sin(lat));
      out.push([lon * 180 / Math.PI, lat * 180 / Math.PI]);
    }
    return out;
  }
  function clearRadius() {
    radiusMi = 0;
    if (map && map.getSource('ring')) map.getSource('ring').setData({ type: 'FeatureCollection', features: [] });
  }
  function touchesCircle(t, c, rm) {
    var kx = 111320 * Math.cos(c[1] * Math.PI / 180), ky = 110574;
    var b = t.bbox, dx = rm / kx, dy = rm / ky;
    if (b[0] > c[0] + dx || b[2] < c[0] - dx || b[1] > c[1] + dy || b[3] < c[1] - dy) return false;
    if (contains(t.geom, c[0], c[1])) return true;
    var r2 = rm * rm;
    return polysOf(t.geom).some(function (p) {
      return p.some(function (ring) {
        for (var i = 1; i < ring.length; i++) {
          var x1 = (ring[i - 1][0] - c[0]) * kx, y1 = (ring[i - 1][1] - c[1]) * ky, x2 = (ring[i][0] - c[0]) * kx, y2 = (ring[i][1] - c[1]) * ky;
          var ex = x2 - x1, ey = y2 - y1, l2 = ex * ex + ey * ey, u = l2 ? -(x1 * ex + y1 * ey) / l2 : 0;
          u = u < 0 ? 0 : (u > 1 ? 1 : u);
          var px = x1 + u * ex, py = y1 + u * ey;
          if (px * px + py * py <= r2) return true;
        }
        return false;
      });
    });
  }
  function setRadius(mi, out) {
    radiusMi = mi;
    if (!mi || !pinLL) { clearRadius(); out.textContent = ''; return; }
    var ring = ringCoords(pinLL, mi), w = 180, s = 90, e = -180, n = -90;
    ring.forEach(function (p) { w = Math.min(w, p[0]); e = Math.max(e, p[0]); s = Math.min(s, p[1]); n = Math.max(n, p[1]); });
    map.getSource('ring').setData({ type: 'FeatureCollection', features: [{ type: 'Feature',
      properties: { label: mi + (mi === 1 ? ' MILE' : ' MILES') }, geometry: { type: 'LineString', coordinates: ring } }] });
    fitTo([w, s, e, n], 15);
    out.textContent = 'Counting tracts…';
    var center = pinLL, want = mi;
    Promise.all(countiesIn(w, s, e, n).map(ensureCounty)).then(function () {
      if (radiusMi !== want || pinLL !== center) return;
      var cnt = { 1: 0, 2: 0, 3: 0, 0: 0 }, total = 0, rm = mi * 1609.344;
      tractById.forEach(function (t) { if (touchesCircle(t, center, rm)) { cnt[t.b]++; total++; } });
      out.replaceChildren();
      add(out, [h('b', { text: total + ' tracts touch the ' + mi + '-mile radius' }), h('br'),
        ORDER.filter(function (b) { return cnt[b]; }).map(function (b, i) {
          return [i ? ' · ' : '', h('span', { class: 'dot', style: 'background:' + BANDS[b].color }), cnt[b] + ' ' + BANDS[b].label];
        })]);
      if (out.scrollIntoView) out.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }).catch(function () { out.textContent = 'Could not load the tracts for this radius.'; });
  }

  /* ------------------------------------------------------------ homes for sale
     data/listings.json is refreshed by a GitHub Action from RentCast (tools/20_fetch_listings.py).
     First tap on a house shows its summary; a second tap opens it on Zillow. */
  var HOMES = { rows: [], byTract: new Map(), loading: null, on: true, sel: -1, cardFor: -1, area: null, updated: '', full: '',
    res: [], n: { match: 0, verify: 0, fail: 0 }, shown: 0, cities: [], cityName: {} };
  var HF = {};
  var FILTER_SVG = '<svg viewBox="0 0 26 26" width="20" height="20" aria-hidden="true"><circle cx="13" cy="13" r="11.5" fill="#1f2937" stroke="#fff" stroke-width="2"/><path d="M7.5 9h11M7.5 13h11M7.5 17h11" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/><circle cx="10.4" cy="9" r="1.9" fill="#1f2937" stroke="#fff" stroke-width="1.4"/><circle cx="15.6" cy="13" r="1.9" fill="#1f2937" stroke="#fff" stroke-width="1.4"/><circle cx="11.6" cy="17" r="1.9" fill="#1f2937" stroke="#fff" stroke-width="1.4"/></svg>';
  var HOME_SVG = '<svg viewBox="0 0 26 26" width="20" height="20" aria-hidden="true"><circle cx="13" cy="13" r="11.5" fill="#1f2937" stroke="#fff" stroke-width="2"/><path d="M13 6.2 19.6 12.6H17.6V19.4H8.4V12.6H6.4Z" fill="#fff"/><rect x="11.6" y="14.6" width="2.8" height="4.8" fill="#1f2937"/></svg>';
  function homeIcon(fill, size, ring) {                /* ring: a colored border instead of white (new listings) */
    var r = (window.devicePixelRatio || 1) > 1 ? 2 : 1, s = size * r, k = size / 26, m = size / 2;
    var c = document.createElement('canvas'); c.width = c.height = s;
    var g = c.getContext('2d');
    g.scale(r, r);
    g.beginPath(); g.arc(m, m, m - (ring ? 2 : 1.5), 0, Math.PI * 2); g.fillStyle = fill; g.fill();
    g.lineWidth = ring ? 3 : 2; g.strokeStyle = ring || '#ffffff'; g.stroke();
    g.beginPath(); g.moveTo(m, 6.2 * k); g.lineTo(19.6 * k, 12.6 * k); g.lineTo(17.6 * k, 12.6 * k); g.lineTo(17.6 * k, 19.4 * k);
    g.lineTo(8.4 * k, 19.4 * k); g.lineTo(8.4 * k, 12.6 * k); g.lineTo(6.4 * k, 12.6 * k); g.closePath(); g.fillStyle = '#ffffff'; g.fill();
    g.fillStyle = fill; g.fillRect(11.6 * k, 14.6 * k, 2.8 * k, 4.8 * k);
    return { img: g.getImageData(0, 0, s, s), pixelRatio: r };
  }
  function badgeIcon(text, fill) {                      /* the NEW or BACK label at the corner of a house */
    var r = (window.devicePixelRatio || 1) > 1 ? 2 : 1, font = '800 9.5px -apple-system, system-ui, "Segoe UI", Roboto, Arial, sans-serif';
    var c = document.createElement('canvas'), g = c.getContext('2d');
    g.font = font;
    var w = Math.ceil(g.measureText(text).width) + 11, ht = 15;
    c.width = w * r; c.height = ht * r;
    g = c.getContext('2d'); g.scale(r, r);
    g.beginPath();
    if (g.roundRect) g.roundRect(0.75, 0.75, w - 1.5, ht - 1.5, 7); else g.rect(0.75, 0.75, w - 1.5, ht - 1.5);
    g.fillStyle = fill; g.fill(); g.lineWidth = 1.5; g.strokeStyle = '#ffffff'; g.stroke();
    g.font = font; g.fillStyle = '#ffffff'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, w / 2, ht / 2 + 0.5);
    return { img: g.getImageData(0, 0, w * r, ht * r), pixelRatio: r };
  }
  function addHomeLayers() {
    var a = homeIcon('#1f2937', 26), q = homeIcon('#a16207', 26), b = homeIcon('#dc2626', 34);
    var an = homeIcon('#1f2937', 26, CFG.newColor), qn = homeIcon('#a16207', 26, CFG.newColor);
    var bn = badgeIcon('NEW', CFG.newColor), bb = badgeIcon('BACK', CFG.newColor);
    map.addImage('home', a.img, { pixelRatio: a.pixelRatio });
    map.addImage('home-q', q.img, { pixelRatio: q.pixelRatio });     /* a home that matches except for details still to check */
    map.addImage('home-n', an.img, { pixelRatio: an.pixelRatio });   /* the same two, listed in the last CFG.newDays days */
    map.addImage('home-qn', qn.img, { pixelRatio: qn.pixelRatio });
    map.addImage('badge-new', bn.img, { pixelRatio: bn.pixelRatio });
    map.addImage('badge-back', bb.img, { pixelRatio: bb.pixelRatio });
    map.addImage('home-sel', b.img, { pixelRatio: b.pixelRatio });
    var empty = { type: 'FeatureCollection', features: [] };
    map.addSource('homes', { type: 'geojson', data: homesFC() });
    map.addSource('fring', { type: 'geojson', data: empty });          /* distance limit around the visitor's center */
    map.addSource('fcenter', { type: 'geojson', data: empty });
    map.addLayer({ id: 'fring-line', type: 'line', source: 'fring', layout: { 'line-join': 'round' },
      paint: { 'line-color': '#0f766e', 'line-width': 2.4, 'line-opacity': 0.9 } });
    map.addLayer({ id: 'fring-label', type: 'symbol', source: 'fring', layout: {
      'symbol-placement': 'line', 'symbol-spacing': 380, 'text-field': ['get', 'label'], 'text-font': FONT, 'text-size': 10.5,
      'text-letter-spacing': 0.1, 'text-offset': [0, -0.9], 'text-keep-upright': true },
      paint: { 'text-color': '#0f766e', 'text-halo-color': 'rgba(255,255,255,0.95)', 'text-halo-width': 1.6 } });
    var isNew = ['>', ['get', 'nw'], 0];
    map.addLayer({ id: 'homes-dot', type: 'circle', source: 'homes', minzoom: 7.5, maxzoom: CFG.homesZoom,   /* zoomed out: small dots, not tappable */
      layout: { 'circle-sort-key': ['get', 'nw'] }, paint: {                                                    /* new listings: larger, colored, on top */
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, ['case', isNew, 3.8, 2.4], 11.9, ['case', isNew, 6, 4.2]],
      'circle-color': ['case', isNew, CFG.newColor, ['==', ['get', 'q'], 1], '#a16207', '#1f2937'],
      'circle-stroke-color': '#ffffff', 'circle-stroke-width': ['case', isNew, 1.6, 1.1] } });
    map.addLayer({ id: 'homes-pin', type: 'symbol', source: 'homes', minzoom: CFG.homesZoom, layout: {
      'icon-image': ['case', isNew, ['case', ['==', ['get', 'q'], 1], 'home-qn', 'home-n'], ['==', ['get', 'q'], 1], 'home-q', 'home'],
      'symbol-sort-key': ['get', 'nw'],
      'icon-size': ['interpolate', ['linear'], ['zoom'], 9, 0.7, CFG.homesZoom, 0.8, 15, 1],
      'icon-allow-overlap': true, 'icon-ignore-placement': true } });
    map.addLayer({ id: 'homes-new', type: 'symbol', source: 'homes', minzoom: CFG.homesZoom, filter: isNew, layout: {
      'icon-image': ['case', ['==', ['get', 'nw'], 2], 'badge-back', 'badge-new'], 'icon-anchor': 'bottom-left', 'icon-offset': [6, -6],
      'symbol-sort-key': ['get', 'nw'],
      'icon-size': ['interpolate', ['linear'], ['zoom'], 9, 0.8, CFG.homesZoom, 0.9, 15, 1],
      'icon-allow-overlap': true, 'icon-ignore-placement': true } });
    map.addLayer({ id: 'homes-price', type: 'symbol', source: 'homes', minzoom: CFG.homesPriceZoom, layout: {
      'text-field': ['get', 'pl'], 'text-font': FONT, 'text-size': 11, 'text-anchor': 'top', 'text-offset': [0, 1.15], 'text-padding': 1 },
      paint: { 'text-color': ['case', ['==', ['get', 'o'], 1], '#b45309', '#111827'],
        'text-halo-color': 'rgba(255,255,255,0.95)', 'text-halo-width': 1.6 } });
    map.addLayer({ id: 'homes-sel', type: 'symbol', source: 'homes', filter: ['==', ['get', 'i'], -1], layout: {
      'icon-image': 'home-sel', 'icon-allow-overlap': true, 'icon-ignore-placement': true } });
    map.addLayer({ id: 'fcenter-dot', type: 'circle', source: 'fcenter',
      paint: { 'circle-radius': 6.5, 'circle-color': '#0f766e', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5 } });
    homesVisibility();
    recompute();
  }
  function priceLabel(p) {
    if (p >= 1e6) return '$' + (p / 1e6).toFixed(p >= 1e7 ? 0 : 2).replace(/\.?0+$/, '') + 'M';
    return '$' + Math.round(p / 1000) + 'K';
  }
  /* Only the homes the current filters show go into the map source. Each feature keeps its row number (i),
     so taps and cards always point at the same raw row whatever the filters are. */
  function homesFC() {
    var feats = [];
    HOMES.fcIds = [];
    HOMES.rows.forEach(function (r, i) {
      var e = HOMES.res[i];
      if (!e || !isShown(i)) return;
      var b = r[HF.band];
      HOMES.fcIds.push(i);
      feats.push({ type: 'Feature', properties: { i: i, b: b == null ? -1 : b, pl: priceLabel(r[HF.price]),
        q: e.st === 'verify' ? 1 : 0, o: e.over ? 1 : 0, nw: newKind(r) }, geometry: { type: 'Point', coordinates: [r[HF.lon], r[HF.lat]] } });
    });
    return { type: 'FeatureCollection', features: feats };
  }
  function cityOf(r) {
    var c = HF.city != null ? r[HF.city] : '';
    if (c) return String(c).trim();
    var parts = String(r[HF.address] || '').split(',');            /* older files: "street, [unit,] City, CA 94519" */
    return parts.length >= 3 ? parts[parts.length - 2].trim() : '';
  }
  function loadHomes() {
    if (HOMES.loading) return HOMES.loading;
    HOMES.loading = fetch('data/listings.json', { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) return null;                                  /* not published yet (404) or unavailable */
      return r.json();
    }).then(function (d) {
      if (!d || !Array.isArray(d.rows) || !Array.isArray(d.fields)) return HOMES;
      HF = {}; d.fields.forEach(function (f, i) { HF[f] = i; });
      HOMES.rows = d.rows; HOMES.area = d.area || null; HOMES.updated = d.updated || ''; HOMES.full = d.full_updated || d.updated || '';
      HOMES.byTract = new Map();
      var cc = {};
      d.rows.forEach(function (r, i) {
        var t = r[HF.tract];
        if (t) {
          if (!HOMES.byTract.has(t)) HOMES.byTract.set(t, []);
          HOMES.byTract.get(t).push(i);
        }
        var cy = cityOf(r), k = slug(cy);
        if (k) { if (!cc[k]) cc[k] = { key: k, name: cy, n: 0 }; cc[k].n++; }
      });
      HOMES.cities = Object.keys(cc).map(function (k) { return cc[k]; }).sort(function (a, b) { return a.name < b.name ? -1 : 1; });
      HOMES.cityName = {}; HOMES.cities.forEach(function (c) { HOMES.cityName[c.key] = c.name; });
      recompute();
      var row = $('lg-homes'), nrow = $('lg-new');
      if (row && HOMES.rows.length) row.hidden = false;
      if (nrow && HOMES.rows.length) nrow.hidden = false;
      return HOMES;
    }).catch(function () { return HOMES; });
    return HOMES.loading;
  }
  function homesVisibility() {
    if (!map) return;
    ['homes-dot', 'homes-pin', 'homes-new', 'homes-price', 'homes-sel', 'fring-line', 'fring-label', 'fcenter-dot'].forEach(function (id) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', HOMES.on ? 'visible' : 'none');
    });
  }
  function setHomesOn(on) {
    HOMES.on = on;
    var row = $('lg-homes');
    if (row) { row.classList.toggle('off', !on); row.setAttribute('aria-pressed', String(on)); }
    homesVisibility();
  }
  function selHome(i) { HOMES.sel = i; if (map) setF('homes-sel', ['==', ['get', 'i'], i]); }
  function homeAt(pt) {
    if (!HOMES.on || !map.getLayer('homes-pin')) return -1;
    var pad = 14, fs = map.queryRenderedFeatures([[pt.x - pad, pt.y - pad], [pt.x + pad, pt.y + pad]], { layers: ['homes-sel', 'homes-new', 'homes-pin'] });
    var best = -1, bd = Infinity;
    fs.forEach(function (f) {
      var p = map.project(f.geometry.coordinates), d = (p.x - pt.x) * (p.x - pt.x) + (p.y - pt.y) * (p.y - pt.y);
      if (d < bd) { bd = d; best = f.properties.i; }
    });
    return best;
  }
  function zillowUrl(addr) {
    return 'https://www.zillow.com/homes/' + encodeURIComponent(addr.replace(/[#,]/g, ' ').trim().replace(/\s+/g, '-')) + '_rb/';
  }
  function redfinUrl(addr) { return 'https://www.google.com/search?q=' + encodeURIComponent('site:redfin.com ' + addr); }
  function fmtDate(iso) {
    var d = new Date(String(iso).slice(0, 10) + 'T00:00:00Z');
    return isNaN(d) ? '' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }
  function fmtStamp(iso) {
    var d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function nf(n) { return Number(n).toLocaleString('en-US'); }
  function localDay() { var d = new Date(), p = function (n) { return (n < 10 ? '0' : '') + n; }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); }
  /* ---- new listings: listed on the market (RentCast's listing date; the date this map first saw the home if that's
     missing) within CFG.newDays days of the visitor's own date. A home with an earlier listing within a year (prev) is
     back on the market. */
  function dayNum(s) { var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 864e5 : null; }
  function todayNum() { var d = new Date(); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5; }
  function listedOn(r) { return (HF.listed != null && r[HF.listed]) || (HF.first != null && r[HF.first]) || ''; }
  function newAge(r) { var d = dayNum(listedOn(r)); return d == null ? null : Math.max(0, todayNum() - d); }
  function newKind(r) {                                   /* 0 not new, 1 new listing, 2 back on the market */
    var a = newAge(r);
    if (a == null || a > CFG.newDays) return 0;
    return HF.prev != null && r[HF.prev] ? 2 : 1;
  }
  function agoText(a) { return a === 0 ? 'today' : a === 1 ? 'yesterday' : a + ' days ago'; }
  function newTag(r) {
    var k = newKind(r);
    return k ? h('span', { class: 'tag new', text: (k === 2 ? 'Back on market · ' : 'New · ') + agoText(newAge(r)) }) : null;
  }
  var FRESH = [[0, 'Any time'], [3, '3 days'], [7, '1 week'], [14, '2 weeks'], [21, '3 weeks']];
  function freshLabel(d) { return d === 7 ? 'week' : d === 3 ? '3 days' : d === 14 ? '2 weeks' : d === 21 ? '3 weeks' : d + ' days'; }
  function homeFacts(r) {
    var f = function (k) { return r[HF[k]]; };
    return [f('beds') != null ? f('beds') + ' bd' : null, f('baths') != null ? f('baths') + ' ba' : null,
      f('sqft') ? nf(f('sqft')) + ' sq ft' : null].filter(Boolean).join(' · ');
  }
  function shortAddr(r) { return String(r[HF.address] || '').replace(/,\s*CA\s+\d{5}(-\d{4})?$/i, ''); }
  function tapHome(i, back) {
    if (HOMES.sel === i && HOMES.cardFor === i) {             /* second tap on the same house */
      track('homes/second-tap', 'Home opened on Zillow with a second tap');
      window.open(zillowUrl(HOMES.rows[i][HF.address]), '_blank', 'noopener');
      return;
    }
    showHome(i, { back: back });
  }

  /* ------------------------------------------------------------ home filters
     One filter state (FS) and one evaluation (evalHome) drive the map pins and prices, the results list, the
     tract lists and every count. Filters, saved searches, the center point, income bands and a visitor's own
     checks stay in this browser (localStorage, keys below). They are never sent anywhere, never put in the
     visit stats, and never written to the shared listing file. */
  var LS = { filter: 'nacamap.filter.v1', saved: 'nacamap.saved.v1', center: 'nacamap.center.v1',
    income: 'nacamap.income.v1', checks: 'nacamap.checks.v1', links: 'nacamap.links.v1' };
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function lsSet(k, v) {
    try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage blocked or full */ }
  }
  var HTYPES = [['sf', 'Single Family', 'Single-family'], ['condo', 'Condo', 'Condo'], ['town', 'Townhouse', 'Townhouse'],
    ['multi', 'Multi-Family', 'Multi-family'], ['mfd', 'Manufactured', 'Manufactured']];
  var TYPE_OF = {}, TYPE_NAME = {};
  HTYPES.forEach(function (t) { TYPE_OF[t[1]] = t[0]; TYPE_NAME[t[0]] = t[2]; });
  var TRACT_CODE = { g: 1, b: 2, x: 3, n: 0 }, TRACT_LETTER = { 1: 'g', 2: 'b', 3: 'x', 0: 'n' };
  var CRIT_LABEL = { type: 'home type', city: 'city', beds: 'bedrooms', baths: 'bathrooms', price: 'price', tract: 'tract color',
    dist: 'distance', hoa: 'HOA', garage: 'garage', pool: 'pool', lot: 'lot size', sqft: 'home size', gone: 'your status check', fresh: 'listing date' };
  var CRIT_SHORT = { type: 'type', city: 'city', beds: 'beds', baths: 'baths', price: 'price', tract: 'tract', dist: 'location',
    hoa: 'HOA', garage: 'garage', pool: 'pool', lot: 'lot', sqft: 'size', gone: 'status', fresh: 'listed' };
  var IB = ['', 'le100', 'le120', 'gt120'];
  var FS = filterDefaults(), CTR = null, INC = {}, CHK = {}, SAVED = { items: [], cur: '' };
  var FROM_LINK = false, PICK = false, LAST_ADDR = null, LIST_N = 50;
  /* A shared link's settings. LINK: what the link holds, and whether this device already kept or turned it down.
     LINKURL: what stays in the address ('live' = the current filters, mirrored as they change; null = nothing).
     URLX: settings every address must keep. While FROM_LINK is true, edits apply to this visit only. */
  var LINK = null, LINKURL = null, CUR_Q = '', URLX = { counting: '' };

  function filterDefaults() {
    return { types: [], cities: [], beds: 0, baths: 0, max: 0, over: false, tracts: [], dist: 0,
      hoa: '', garage: 0, pool: '', lot: 0, sqft: 0, view: 'verify', sort: 'price', gone: 'hide', fresh: 0 };   /* gone: homes the visitor marked pending or sold */
                                                       /* fresh: listed in the last N days (0 = any time); keep it last, see linkKey */
  }
  function arr(v) { return Array.isArray(v) ? v : []; }
  function uniq(a) { return a.filter(function (x, i) { return a.indexOf(x) === i; }); }
  function numIn(v, lo, hi) { var n = Number(v); return (v === '' || v == null || !isFinite(n) || n < lo || n > hi) ? 0 : n; }
  function normFilter(o) {
    var f = filterDefaults();
    if (!o || typeof o !== 'object') return f;
    f.types = uniq(arr(o.types).map(String).filter(function (x) { return TYPE_NAME[x]; }));
    if (f.types.length === HTYPES.length) f.types = [];
    f.cities = uniq(arr(o.cities).map(function (x) { return slug(x); }).filter(Boolean)).slice(0, 80);
    f.beds = [1, 2, 3, 4, 5].indexOf(Number(o.beds)) >= 0 ? Number(o.beds) : 0;
    f.baths = [1, 1.5, 2, 3, 4].indexOf(Number(o.baths)) >= 0 ? Number(o.baths) : 0;
    f.max = Math.round(numIn(o.max, 10000, 100000000));
    f.over = !!o.over;
    f.tracts = uniq(arr(o.tracts).map(Number).filter(function (b) { return b === 0 || b === 1 || b === 2 || b === 3; })).sort();
    if (f.tracts.length === 4) f.tracts = [];
    f.dist = Math.round(numIn(o.dist, 0.1, 100) * 10) / 10;
    f.hoa = o.hoa === 'none' ? 'none' : '';
    f.garage = [1, 2, 3].indexOf(Number(o.garage)) >= 0 ? Number(o.garage) : 0;
    f.pool = o.pool === 'none' ? 'none' : '';
    f.lot = Math.round(numIn(o.lot, 100, 50000000));
    f.sqft = Math.round(numIn(o.sqft, 100, 100000));
    f.view = o.view === 'confirmed' ? 'confirmed' : 'verify';
    f.sort = ['price', 'dist', 'new', 'lot'].indexOf(o.sort) >= 0 ? o.sort : 'price';
    f.gone = o.gone === 'show' ? 'show' : 'hide';
    f.fresh = [3, 7, 14, 21].indexOf(Number(o.fresh)) >= 0 ? Number(o.fresh) : 0;
    return f;
  }
  function sameFilter(a, b) { return JSON.stringify(normFilter(a)) === JSON.stringify(normFilter(b)); }
  function activeKeys(f) {
    var k = [];
    if (f.types.length) k.push('type'); if (f.cities.length) k.push('city'); if (f.beds) k.push('beds'); if (f.baths) k.push('baths');
    if (f.max) k.push('price'); if (f.tracts.length) k.push('tract'); if (f.dist) k.push('dist'); if (f.hoa) k.push('hoa');
    if (f.garage) k.push('garage'); if (f.pool) k.push('pool'); if (f.lot) k.push('lot'); if (f.sqft) k.push('sqft');
    if (f.fresh) k.push('fresh');
    return k;
  }
  function validLL(ll) {
    return Array.isArray(ll) && isFinite(ll[0]) && isFinite(ll[1]) && ll[0] > -130 && ll[0] < -110 && ll[1] > 30 && ll[1] < 45;
  }
  function ownFilter() { return normFilter(lsGet(LS.filter, null)); }
  function ownCenter() {
    var c = lsGet(LS.center, null);
    return c && validLL(c.ll) ? { ll: [Number(c.ll[0]), Number(c.ll[1])], label: String(c.label || 'Saved center').slice(0, 160), src: String(c.src || ''), at: String(c.at || '') } : null;
  }
  function loadPrefs() {
    FS = ownFilter();
    CTR = ownCenter();
    var inc = lsGet(LS.income, {}) || {};
    INC = {};
    Object.keys(inc).forEach(function (k) { if (/^\d{5}:\d{4}$/.test(k) && IB.indexOf(inc[k]) > 0) INC[k] = inc[k]; });
    var ck = lsGet(LS.checks, {});
    CHK = ck && typeof ck === 'object' && !Array.isArray(ck) ? ck : {};
    var sv = lsGet(LS.saved, null);
    SAVED = { items: [], cur: '' };
    if (sv && Array.isArray(sv.items)) {
      SAVED.items = sv.items.filter(function (x) { return x && x.id && x.name; }).slice(0, 50).map(function (x) {
        return { id: String(x.id), name: String(x.name).slice(0, 60), f: normFilter(x.f), at: String(x.at || '') };
      });
      SAVED.cur = SAVED.items.some(function (x) { return x.id === sv.cur; }) ? String(sv.cur) : '';
    }
  }
  function storeSaved() { lsSet(LS.saved, { v: 1, cur: SAVED.cur, items: SAVED.items }); }

  /* URL: ?homes=1&type=sf&beds=3&baths=1.5&max=650000&over=1&city=antioch,pittsburg&tract=g,b&dist=6&hoa=none&pool=none
     &garage=1&lot=5000&sqft=1400&new=7&view=confirmed&sort=new[&c=lon,lat]. Income bands and notes are never put in links. */
  var FKEYS = ['type', 'city', 'beds', 'baths', 'max', 'over', 'tract', 'dist', 'hoa', 'garage', 'pool', 'lot', 'sqft', 'new', 'view', 'sort'];
  function filterFromUrl(sp) {
    if (!sp.has('homes') && !FKEYS.some(function (k) { return sp.has(k); })) return null;
    var list = function (k) { return (sp.get(k) || '').split(',').map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean); };
    return normFilter({ types: list('type'), cities: list('city'), beds: sp.get('beds'), baths: sp.get('baths'), max: sp.get('max'),
      over: sp.get('over') === '1', tracts: list('tract').map(function (c) { return TRACT_CODE[c]; }), dist: sp.get('dist'),
      hoa: sp.get('hoa'), garage: sp.get('garage'), pool: sp.get('pool'), lot: sp.get('lot'), sqft: sp.get('sqft'),
      fresh: sp.get('new'), view: sp.get('view'), sort: sp.get('sort') });
  }
  function centerFromUrl(v) {
    var m = String(v || '').match(/^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,2}(?:\.\d+)?)\s*$/);
    if (!m) return null;
    var ll = [parseFloat(m[1]), parseFloat(m[2])];
    return validLL(ll) ? ll : null;
  }
  function filterParams(f, c) {
    var p = ['homes=1'];
    if (f.types.length) p.push('type=' + f.types.join(','));
    if (f.cities.length) p.push('city=' + f.cities.join(','));
    if (f.beds) p.push('beds=' + f.beds);
    if (f.baths) p.push('baths=' + f.baths);
    if (f.max) p.push('max=' + f.max);
    if (f.over) p.push('over=1');
    if (f.tracts.length) p.push('tract=' + f.tracts.map(function (b) { return TRACT_LETTER[b]; }).join(','));
    if (f.dist) p.push('dist=' + f.dist);
    if (f.hoa) p.push('hoa=none');
    if (f.garage) p.push('garage=' + f.garage);
    if (f.pool) p.push('pool=none');
    if (f.lot) p.push('lot=' + f.lot);
    if (f.sqft) p.push('sqft=' + f.sqft);
    if (f.fresh) p.push('new=' + f.fresh);
    if (f.view !== 'verify') p.push('view=' + f.view);
    if (f.sort !== 'price') p.push('sort=' + f.sort);
    if (c) p.push('c=' + Number(c[0]).toFixed(3) + ',' + Number(c[1]).toFixed(3));   /* rounded to about 100 m */
    return p;
  }
  function filterLink(withCenter) { return BASE + '?' + filterParams(FS, withCenter && CTR ? CTR.ll : null).join('&'); }
  /* Links this device already kept or turned down are remembered, so a Home Screen icon made from a link uses the
     visitor's own filters from then on. "Use the link's filters" brings the link back for a visit. */
  function linkKey(f, c) {
    var n = normFilter(f);
    if (!n.fresh) delete n.fresh;                        /* added Dec 2026: links decided before then keep the same key */
    return JSON.stringify([n, c ? [Number(c[0]).toFixed(3), Number(c[1]).toFixed(3)] : null]);
  }
  function decidedLinks() { var a = lsGet(LS.links, []); return Array.isArray(a) ? a.filter(function (x) { return typeof x === 'string'; }) : []; }
  function rememberLink() {
    var a = decidedLinks();
    Array.prototype.slice.call(arguments).forEach(function (k) { if (k) { a = a.filter(function (x) { return x !== k; }); a.unshift(k); } });
    lsSet(LS.links, a.slice(0, 30));
  }
  function keepLinkFilters() {
    var lc = CTR && CTR.src === 'link' ? CTR.ll : null;
    lsSet(LS.filter, FS);
    rememberLink(LINK && LINK.key, linkKey(FS, lc));
    FROM_LINK = false;
    LINKURL = { f: normFilter(FS), c: lc };
    if (LINK) LINK.note = false;
    syncUrl();
    track('search/keep-link', 'Filters from a link kept');
  }
  function dropLinkFilters() {
    rememberLink(LINK && LINK.key, linkKey(FS, CTR && CTR.src === 'link' ? CTR.ll : null));
    FROM_LINK = false; LINKURL = null;
    if (LINK) LINK.note = false;
    FS = ownFilter();
    if (CTR && CTR.src === 'link') CTR = ownCenter();
    recompute(); syncUrl();
    track('search/drop-link', 'Own filters chosen over a link');
  }
  function useLinkFilters() {
    if (!LINK) return;
    FS = normFilter(LINK.f);
    if (LINK.c) CTR = { ll: LINK.c.slice(), label: 'Center from a shared link', src: 'link', at: '' };
    FROM_LINK = true; LINKURL = 'live'; LINK.note = false;
    recompute(); syncUrl();
  }

  /* ---- NACA rule for a visitor's income band (Qualification Workbook 26.6, printed pages 22, 24-25 and 31-32).
     ib: 'le100' (at or below 100% of the area median), 'le120' (above 100% through 120%), 'gt120' (above 120%), or null.
     b: the tract's band: 1 = 80% or below, 2 = above 80% to 100%, 3 = above 100%, 0 = no FFIEC figure.
     Returns null when no band is entered: the map never guesses a visitor's income. */
  function nacaRule(ib, b) {
    if (!ib) return null;
    if (ib === 'le100') return { geo: 'yes', rate: 'priority' };
    if (ib === 'le120') return { geo: 'yes', rate: b === 1 ? 'priority' : (b === 0 ? 'unknown' : 'standard'), chart: b !== 3 };   /* printed p.25's chart has no row for 100-120% in a tract above 100% */
    if (b === 1) return { geo: 'yes', rate: 'priority' };
    if (b === 2) return { geo: 'yes', rate: 'standard' };
    if (b === 3) return { geo: 'no', rate: 'none' };
    return { geo: 'unknown', rate: 'unknown' };
  }
  function incomeBandOf(pct) {                                   /* a confirmed income percentage -> band; anything invalid -> null */
    var n = Number(pct);
    if (pct == null || pct === '' || !isFinite(n) || n <= 0) return null;
    return n <= 100 ? 'le100' : (n <= 120 ? 'le120' : 'gt120');
  }
  function tractBandOf(pct) {                                    /* same rule the build script applies to FFIEC figures */
    var n = Number(pct);
    if (pct == null || pct === '' || !isFinite(n) || n <= 0) return 0;
    return n <= 80 ? 1 : (n <= 100 ? 2 : 3);
  }
  function incomeKey(m) { return m + ':' + ((META && META.ffiec_year) || 2026); }
  function incomeFor(m) {
    var a = META && META.msas[m];
    return a && a.mfi > 0 ? (INC[incomeKey(m)] || null) : null;   /* no published median: the band stays unknown */
  }
  function ibLabel(v, mfi) {
    var hi = Math.round(mfi * 1.2);
    return v === 'le100' ? 'At or below 100% (≤ ' + money(mfi) + ')'
      : v === 'le120' ? 'Above 100% to 120% (≤ ' + money(hi) + ')'
      : v === 'gt120' ? 'Above 120% (> ' + money(hi) + ')' : 'Not entered';
  }
  function ruleText(res) {
    if (res.geo === 'no') return 'At this income band, NACA can’t be used in this tract.';
    if (res.geo === 'unknown') return 'This tract has no FFIEC income figure, so whether NACA can be used here at this income band is unknown. Ask your NACA counselor.';
    if (res.rate === 'priority') return 'At this income band, you can buy here with NACA at the Priority Rate.';
    if (res.rate === 'standard') return 'At this income band, you can buy here with NACA at the standard rate.' +
      (res.chart === false ? ' NACA’s rate chart doesn’t list this case, so confirm the rate with your counselor.' : '');
    return 'At this income band, you can buy here with NACA. The rate depends on the tract’s income figure, which the FFIEC doesn’t publish; ask your NACA counselor.';
  }
  function homeMsa(r) { var g = r[HF.tract], c = g && META && META.counties[String(g).slice(2, 5)]; return c ? c.m : null; }

  /* ---- distance */
  function miles(a, b) {
    var R = 3958.7613, k = Math.PI / 180, dLat = (b[1] - a[1]) * k, dLon = (b[0] - a[0]) * k;
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a[1] * k) * Math.cos(b[1] * k) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }
  function setCenter(c, persist) {
    CTR = c ? { ll: [Number(c.ll[0]), Number(c.ll[1])], label: String(c.label || '').slice(0, 160), src: c.src || '',
      at: localDay() } : null;
    if (persist) lsSet(LS.center, CTR);
    recompute();
    syncUrl();
  }
  function drawCenter() {
    if (!map || !map.getSource('fring')) return;
    var on = !!CTR;
    map.getSource('fcenter').setData({ type: 'FeatureCollection', features: on ? [{ type: 'Feature', properties: {},
      geometry: { type: 'Point', coordinates: CTR.ll } }] : [] });
    map.getSource('fring').setData({ type: 'FeatureCollection', features: on && FS.dist ? [{ type: 'Feature',
      properties: { label: FS.dist + ' MI FROM YOUR CENTER' }, geometry: { type: 'LineString', coordinates: ringCoords(CTR.ll, FS.dist) } }] : [] });
  }

  /* ---- a visitor's own checks of a home (garage, pool, HOA, yard, notes), kept on this device by address */
  function addrKey(r) { return String(r[HF.address] || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
  function homeKey(r) { var id = HF.id != null ? r[HF.id] : ''; return id ? 'id:' + String(id) : addrKey(r); }
  function checksFor(r) {
    var c = CHK[homeKey(r)] || CHK[addrKey(r)];          /* checks saved before the feed carried ids are found by address */
    return c && typeof c === 'object' ? c : {};
  }

  /* ---- the one evaluation: every enabled requirement is pass, fail or unknown.
     A known failure excludes the home. Unknowns make it "needs a check": shown only in the verification view. */
  function evalHome(i, f, C) { return evalRow(HOMES.rows[i], i, f, C); }
  function evalRow(r, i, f, C) {
    var g = function (k) { return HF[k] == null ? null : r[HF[k]]; };
    var fail = [], unk = [], over = false, d = null;
    var need = function (k, ok) { if (ok === true) return; if (ok === false) fail.push(k); else unk.push(k); };
    if (f.types.length) { var ty = g('type'); need('type', ty ? f.types.indexOf(TYPE_OF[ty] || slug(ty)) >= 0 : null); }
    if (f.cities.length) { var cy = cityOf(r); need('city', cy ? f.cities.indexOf(slug(cy)) >= 0 : null); }
    if (f.beds) need('beds', g('beds') == null ? null : g('beds') >= f.beds);
    if (f.baths) need('baths', g('baths') == null ? null : g('baths') >= f.baths);
    if (f.max) {
      var p = g('price');
      if (p == null || !(p > 0)) need('price', null);           /* an unknown price never satisfies a price cap */
      else if (p > f.max) { if (f.over) over = true; else need('price', false); }
    }
    if (f.tracts.length) { var b = g('band'); need('tract', b == null || !g('tract') ? null : f.tracts.indexOf(b) >= 0); }
    if (C) {
      var lon = g('lon'), lat = g('lat');
      d = lon == null || lat == null ? null : miles(C, [lon, lat]);
      if (f.dist) need('dist', d == null ? null : d <= f.dist + 1e-9);   /* inclusive, on the unrounded distance */
    }
    var ck = checksFor(r);
    if (f.hoa === 'none') {
      var fee = g('hoa');
      need('hoa', ck.hoa === 'none' ? true : ck.hoa === 'yes' ? false : (fee > 0 ? false : null));   /* a missing or $0 fee is unknown */
    }
    if (f.garage) need('garage', typeof ck.garage === 'number' ? ck.garage >= f.garage : null);
    if (f.pool === 'none') need('pool', ck.pool === true ? false : ck.pool === false ? true : null);
    if (f.lot) need('lot', g('lot') == null ? null : g('lot') >= f.lot);
    if (f.sqft) need('sqft', g('sqft') == null ? null : g('sqft') >= f.sqft);
    if (f.fresh) { var ag = newAge(r); need('fresh', ag != null && ag <= f.fresh); }   /* no listing date: not counted as new */
    var marked = ck.status === 'pending' || ck.status === 'sold' ? ck.status : '';
    if (marked && f.gone !== 'show') fail.push('gone');                /* the visitor found it is no longer for sale */
    return { i: i, fail: fail, unk: unk, over: over, d: d, gone: marked, st: fail.length ? 'fail' : (unk.length ? 'verify' : 'match') };
  }
  function isShown(i) {
    var e = HOMES.res[i];
    return !!e && (e.st === 'match' || (e.st === 'verify' && FS.view === 'verify'));
  }
  function recompute() {
    var C = CTR ? CTR.ll : null, res = new Array(HOMES.rows.length), n = { match: 0, verify: 0, fail: 0 };
    for (var i = 0; i < HOMES.rows.length; i++) { res[i] = evalHome(i, FS, C); n[res[i].st]++; }
    HOMES.res = res; HOMES.n = n;
    HOMES.shown = n.match + (FS.view === 'verify' ? n.verify : 0);
    if (map && map.getSource('homes')) {
      map.getSource('homes').setData(homesFC());
      var act = activeKeys(FS).length > 0, pinZ = act && HOMES.shown <= 250 ? 9 : CFG.homesZoom;   /* fewer homes: houses from farther out */
      if (map.getLayer('homes-dot')) map.setLayerZoomRange('homes-dot', 7.5, pinZ);
      if (map.getLayer('homes-pin')) map.setLayerZoomRange('homes-pin', pinZ, 24);
      if (map.getLayer('homes-new')) map.setLayerZoomRange('homes-new', pinZ, 24);
      if (map.getLayer('homes-price')) map.setLayerZoomRange('homes-price', act && HOMES.shown <= 80 ? 12.5 : CFG.homesPriceZoom, 24);
    }
    if (HOMES.sel >= 0 && !isShown(HOMES.sel)) selHome(-1);   /* never leave a red marker on a home the filters hide */
    else if (HOMES.cardFor >= 0 && HOMES.sel < 0 && isShown(HOMES.cardFor)) selHome(HOMES.cardFor);   /* back in the filters: mark it again */
    if (HOMES.cardFor >= 0) homeStatusRefresh(HOMES.cardFor);
    drawCenter();
    homesUI();
  }
  function setFilter(f, opts) {
    opts = opts || {};
    var before = activeKeys(FS);
    FS = normFilter(f);
    if (FROM_LINK) syncUrl();                                     /* a shared link's filters: this visit only, kept in the address */
    else if (opts.persist !== false) lsSet(LS.filter, FS);
    activeKeys(FS).forEach(function (k) { if (before.indexOf(k) < 0) track('filter/' + k, 'Home filter used: ' + CRIT_LABEL[k], true); });
    recompute();
  }
  function homesUI() {
    var total = HOMES.rows.length, act = activeKeys(FS).length || HOMES.n.fail, sub = $('lg-homes-sub'), btn = $('homes-btn');
    if (sub && total) sub.textContent = act ? nf(HOMES.shown) + ' of ' + nf(total) + ' match your filters' : nf(total) + ' around Concord and Clayton';
    var nsub = $('lg-new-sub');
    if (nsub && total) {
      var nn = 0;
      HOMES.res.forEach(function (e) { if (isShown(e.i) && newKind(HOMES.rows[e.i])) nn++; });
      nsub.textContent = 'Listed in the last ' + freshLabel(CFG.newDays) + ' · ' + nf(nn) + (act ? ' of your matches' : ' in all');
    }
    if (btn && total) {
      btn.hidden = false;
      var parts = [h('span', { svg: HOME_SVG }), h('span', { class: 'hb-t', text: 'Homes' })];
      if (act) parts.push(h('span', { class: 'hb-s', text: ' · ' }), h('span', { class: 'hb-n', text: nf(HOMES.shown) }));
      btn.replaceChildren.apply(btn, parts);                     /* never pass null: the DOM would print it as text */
      btn.classList.toggle('has-n', !!act);
      btn.setAttribute('aria-label', act ? 'Homes for sale: ' + HOMES.shown + ' match your filters' : 'Homes for sale');
    }
    var fbtn = $('filters-btn'), nset = activeKeys(FS).length;
    if (fbtn && total) {                                         /* always on screen: the way back to the filters from any view */
      fbtn.hidden = false;
      fbtn.replaceChildren(h('span', { svg: FILTER_SVG }), h('span', { class: 'fb-t', text: 'Filters' }));
      fbtn.setAttribute('aria-label', nset ? 'Edit home filters (' + nset + ' set)' : 'Filter homes');
      fbtn.title = nset ? 'Edit home filters' : 'Filter homes';
      var brand = fbtn.parentNode;
      if (brand) { brand.classList.add('homes-on'); brand.classList.toggle('long-n', !!act && HOMES.shown >= 1000); }
    }
  }
  function listWords(a, conj) { return a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' ' + (conj || 'and') + ' ' + a[a.length - 1]; }
  function cityName(k) { return HOMES.cityName[k] || k.replace(/-/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); }); }
  function filterSummary(f) {
    var s = [];
    if (f.types.length) s.push(f.types.map(function (c) { return TYPE_NAME[c]; }).join(', '));
    if (f.beds) s.push(f.beds + '+ bd');
    if (f.baths) s.push(f.baths + '+ ba');
    if (f.max) s.push('Up to ' + priceLabel(f.max) + (f.over ? ', plus higher (labeled)' : ''));
    if (f.cities.length) s.push(f.cities.length <= 2 ? f.cities.map(cityName).join(', ') : f.cities.length + ' cities');
    if (f.tracts.length) s.push(f.tracts.map(function (b) { return BANDS[b].label; }).join(', '));
    if (f.dist) s.push('Within ' + f.dist + ' mi' + (CTR ? '' : ' (set a center)'));
    if (f.hoa) s.push('No HOA');
    if (f.garage) s.push(f.garage + '+ garage spaces');
    if (f.pool) s.push('No pool');
    if (f.lot) s.push('Lot ' + nf(f.lot) + '+ sq ft');
    if (f.sqft) s.push(nf(f.sqft) + '+ sq ft');
    if (f.fresh) s.push('Listed in the last ' + freshLabel(f.fresh));
    return s;
  }
  function failText(k, f) {
    return { type: 'not ' + listWords(f.types.map(function (c) { return TYPE_NAME[c].toLowerCase(); }), 'or'), city: 'not in your cities',
      beds: 'fewer than ' + f.beds + ' bedrooms', baths: 'fewer than ' + f.baths + ' bathrooms', price: 'above ' + priceLabel(f.max),
      tract: 'not in your tract colors', dist: 'more than ' + f.dist + ' mi from your center', hoa: 'has an HOA',
      garage: 'fewer than ' + f.garage + ' garage spaces', pool: 'has a pool', lot: 'lot under ' + nf(f.lot) + ' sq ft',
      sqft: 'under ' + nf(f.sqft) + ' sq ft', gone: 'you marked it pending or sold',
      fresh: 'listed more than ' + (f.fresh === 7 ? 'a week' : freshLabel(f.fresh)) + ' ago' }[k] || CRIT_LABEL[k];
  }

  /* ---- results list */
  function sortedShown() {
    var R = HOMES.rows, ids = [], s = FS.sort === 'dist' && !CTR ? 'price' : FS.sort;
    HOMES.res.forEach(function (e) { if (isShown(e.i)) ids.push(e.i); });
    var key = {
      price: function (i) { return R[i][HF.price]; },
      dist: function (i) { var d = HOMES.res[i].d; return d == null ? Infinity : d; },
      new: function (i) { var d = dayNum(listedOn(R[i])); return d == null ? Infinity : -d; },   /* same date as the NEW mark */
      lot: function (i) { var l = R[i][HF.lot]; return l == null ? Infinity : -l; }
    }[s];
    ids.sort(function (a, b) { var x = key(a), y = key(b); return (x === y ? 0 : (x < y ? -1 : 1)) || R[a][HF.price] - R[b][HF.price]; });
    return ids;
  }
  function homeRow(i, back, ev) {
    var r = HOMES.rows[i], e = HOMES.res[i], b = r[HF.band], tags = [], nt = newTag(r);
    if (nt) tags.push(nt);
    if (e && e.over) tags.push(h('span', { class: 'tag over', text: 'Above budget' }));
    if (e && e.st === 'verify') tags.push(h('span', { class: 'tag q', text: 'Check ' + listWords(e.unk.map(function (k) { return CRIT_SHORT[k]; })) }));
    if (e && e.d != null) tags.push(h('span', { class: 'tag', text: e.d.toFixed(1) + ' mi' }));
    if (e && e.gone) tags.push(h('span', { class: 'tag gone', text: e.gone === 'pending' ? 'You marked: pending' : 'You marked: sold or off market' }));
    return h('button', { class: 'home-row', type: 'button', onclick: function () {
      track(ev || 'homes/from-list', ev === 'homes/from-tract' ? 'Home opened from a tract card' : 'Home opened from the homes list');
      showHome(i, { fly: true, back: back });
    } },
      h('b', { class: e && e.over ? 'over' : null, text: priceLabel(r[HF.price]) }),
      h('span', { class: 'hr-tx' },
        h('span', { text: homeFacts(r) || (r[HF.type] || 'Home') }),
        h('small', null, b != null && BANDS[b] ? h('span', { class: 'dot', style: 'background:' + BANDS[b].color }) : null, shortAddr(r)),
        tags.length ? h('span', { class: 'tags' }, tags) : null));
  }
  function coverageNotes() {
    var a = HOMES.area, out = [];
    if (FS.dist && !CTR) out.push('Set a center to use the ' + FS.dist + '-mile limit. Until then, distance isn’t applied.');
    if (FS.dist && CTR && a && a.center) {
      var dc = miles(CTR.ll, a.center), R = a.radius_mi || 0;
      if (dc - FS.dist > R) out.push('Your ' + FS.dist + '-mile circle is outside the listing area, so this free version has no listings there.');
      else if (dc + FS.dist > R) out.push('Part of your ' + FS.dist + '-mile circle is outside the listing area. Homes there aren’t included.');
    }
    if (FS.sort === 'dist' && !CTR) out.push('Sorted by price: set a center to sort by distance.');
    return out;
  }
  function emptyText() {
    if (FS.view === 'confirmed' && HOMES.n.verify) {
      var u = {};
      HOMES.res.forEach(function (e) { if (e.st === 'verify') e.unk.forEach(function (k) { u[k] = 1; }); });
      return 'No homes have every required detail confirmed. ' + nf(HOMES.n.verify) + (HOMES.n.verify === 1 ? ' candidate needs ' : ' candidates need ') +
        listWords(Object.keys(u).map(function (k) { return CRIT_LABEL[k]; }), 'or') + ' checked.';
    }
    var cnt = {};
    HOMES.res.forEach(function (e) { e.fail.forEach(function (k) { cnt[k] = (cnt[k] || 0) + 1; }); });
    var top = Object.keys(cnt).sort(function (a, b) { return cnt[b] - cnt[a]; }).slice(0, 3);
    return 'No homes match these filters.' + (top.length ? ' The filters that rule out the most homes: ' +
      listWords(top.map(function (k) { return CRIT_LABEL[k] + ' (' + nf(cnt[k]) + ')'; })) + '.' : '');
  }
  function segBar(opts, cur, onPick, label) {
    var bar = h('div', { class: 'seg', role: 'group', 'aria-label': label });
    opts.forEach(function (o) {
      var b = h('button', { type: 'button', 'aria-pressed': String(String(o[0]) === String(cur)), text: o[1] });
      b.addEventListener('click', function () {
        Array.prototype.forEach.call(bar.children, function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        onPick(o[0]);
      });
      bar.appendChild(b);
    });
    return bar;
  }
  function showHomesList(o) {
    o = o || {};
    PICK = false;
    if (!HOMES.on) setHomesOn(true);
    if (!HOMES.rows.length) busy('Loading homes for sale…');
    return loadHomes().then(function () {
      if (!HOMES.rows.length) {
        message('Homes for sale', 'The list of homes for sale isn’t available right now. Please try again later.');
        return;
      }
      if (!o.keepMore) LIST_N = 50;
      renderHomesList();
      if (!o.keepMore) homesIntoView();
      if (!o.quiet) track('homes/list', 'Homes list opened');
    });
  }
  function homesIntoView() {
    if (!map || !HOMES.shown) return;
    var ids = sortedShown(), w = 180, s = 90, e = -180, n = -90;
    if (ids.length > 250) { var a = HOMES.area; if (!a || !a.center) return; var bb = bboxOf({ type: 'Polygon', coordinates: [ringCoords(a.center, a.radius_mi)] }); w = bb[0]; s = bb[1]; e = bb[2]; n = bb[3]; }
    else ids.forEach(function (i) { var r = HOMES.rows[i]; w = Math.min(w, r[HF.lon]); e = Math.max(e, r[HF.lon]); s = Math.min(s, r[HF.lat]); n = Math.max(n, r[HF.lat]); });
    var mb = map.getBounds(), inView = mb.getWest() < e && mb.getEast() > w && mb.getSouth() < n && mb.getNorth() > s;
    if (map.getZoom() < 9 || !inView) fitTo([w - 0.004, s - 0.004, e + 0.004, n + 0.004], 14);
  }
  function renderHomesList() {
    var ids = sortedShown(), total = HOMES.rows.length, act = activeKeys(FS), scroll = $('panel-body').scrollTop;
    var back = { label: 'Back to the homes list', fn: function () { showHomesList({ quiet: true, keepMore: true }).then(function () { $('panel-body').scrollTop = scroll; }); } };
    var a = HOMES.area;
    var narrowed = act.length > 0 || HOMES.n.fail > 0;
    var head = narrowed ? (ids.length === 1 ? '1 home matches' : nf(ids.length) + ' homes match') : nf(total) + ' homes for sale';
    var sub = [];
    if (narrowed) {
      sub.push(nf(HOMES.n.match) + ' confirmed');
      if (HOMES.n.verify) sub.push(nf(HOMES.n.verify) + (FS.view === 'verify' ? ' need a check (amber)' : ' more need a check (hidden)'));
      sub.push('out of ' + nf(total));
    }
    var nNew = ids.filter(function (i) { return newKind(HOMES.rows[i]); }).length;
    if (nNew) sub.push(nf(nNew) + ' new in the last ' + freshLabel(CFG.newDays));
    var chipsRow = act.length ? h('div', { class: 'fchips' }, filterSummary(FS).map(function (s) { return h('span', { class: 'fchip', text: s }); })) : null;
    var linkBox = h('div', { class: 'copybox', hidden: true });
    var copyBtn = h('button', { type: 'button', text: 'Copy link to these filters' });
    copyBtn.addEventListener('click', function () {
      if (CTR && linkBox.hidden) {                          /* ask first whether the center point goes in the link */
        linkBox.hidden = false;
        linkBox.replaceChildren(h('p', { class: 'note', text: 'Include your center point in the link? It is rounded to about 100 meters.' }),
          h('div', { class: 'examples' },
            h('button', { type: 'button', onclick: function (e) { copyText(filterLink(false), e.currentTarget); track('search/copy-link', 'Filtered homes link copied'); } }, 'Copy without center'),
            h('button', { type: 'button', onclick: function (e) { copyText(filterLink(true), e.currentTarget); track('search/copy-link', 'Filtered homes link copied'); } }, 'Copy with center')));
        return;
      }
      copyText(filterLink(false), copyBtn);
      track('search/copy-link', 'Filtered homes link copied');
    });
    var more = ids.length > LIST_N ? h('button', { class: 'more', type: 'button', text: 'Show ' + Math.min(50, ids.length - LIST_N) + ' more' }) : null;
    var rows = h('div', { class: 'rows hl-rows' }, ids.slice(0, LIST_N).map(function (i) { return homeRow(i, back, 'homes/from-list'); }));
    if (more) more.addEventListener('click', function () {
      ids.slice(LIST_N, LIST_N + 50).forEach(function (i) { rows.appendChild(homeRow(i, back, 'homes/from-list')); });
      LIST_N += 50;
      if (ids.length > LIST_N) more.textContent = 'Show ' + Math.min(50, ids.length - LIST_N) + ' more'; else more.remove();
    });
    var showMap = h('button', { type: 'button', text: 'Show on the map' });
    showMap.addEventListener('click', function () {
      if (!ids.length || !map) return;
      var w = 180, s = 90, e = -180, n = -90;
      ids.forEach(function (i) { var r = HOMES.rows[i]; w = Math.min(w, r[HF.lon]); e = Math.max(e, r[HF.lon]); s = Math.min(s, r[HF.lat]); n = Math.max(n, r[HF.lat]); });
      fitTo([w - 0.004, s - 0.004, e + 0.004, n + 0.004], 15);
      track('homes/show-on-map', 'Filtered homes shown on the map');
    });
    var node = h('div', { class: 'hl' },
      h('div', { class: 'eyebrow', text: 'Homes for sale' + (FROM_LINK ? ' · filters from a shared link' : '') }),
      h('div', { class: 'lh', text: head }),
      sub.length ? h('div', { class: 'lsub', text: sub.join(' · ') }) : null,
      chipsRow,
      h('div', { class: 'hl-tools' },
        h('button', { class: 'btn-main', type: 'button', onclick: showFilterEditor }, act.length ? 'Edit filters' : 'Filter homes'),
        h('button', { type: 'button', onclick: showSaved }, 'Saved searches' + (SAVED.items.length ? ' (' + SAVED.items.length + ')' : '')),
        act.length ? h('button', { type: 'button', onclick: function () { setFilter(filterDefaults()); track('search/reset', 'Home filters reset'); renderHomesList(); } }, 'Reset') : null),
      FROM_LINK ? h('div', { class: 'linkbar' },
        h('p', { text: 'These filters came from a link. They apply to this visit only; your own saved filters are unchanged.' }),
        h('div', { class: 'examples' },
          h('button', { type: 'button', class: 'pri', onclick: function () { keepLinkFilters(); renderHomesList(); } }, 'Keep as my filters'),
          h('button', { type: 'button', onclick: function () { dropLinkFilters(); renderHomesList(); } }, 'Use my own filters'))) : null,
      !FROM_LINK && LINK && LINK.note && (rememberLink('n:' + LINK.key) || true) ? h('div', { class: 'linkbar' },
        h('p', { text: 'This device already kept or turned down this link’s filters, so your own filters are shown.' }),
        h('div', { class: 'examples' }, h('button', { type: 'button', onclick: function () { useLinkFilters(); renderHomesList(); } }, 'Use the link’s filters'))) : null,
      act.length && (HOMES.n.verify || FS.view === 'confirmed') ? h('div', { class: 'hl-row' }, h('span', { class: 'lbl', text: 'Missing details' }),
        segBar([['verify', 'Include, marked (' + nf(HOMES.n.match + HOMES.n.verify) + ')'], ['confirmed', 'Confirmed only (' + nf(HOMES.n.match) + ')']], FS.view, function (v) {
          setFilter(Object.assign({}, FS, { view: v })); track('homes/view-' + v, v === 'confirmed' ? 'Only confirmed matches shown' : 'Homes needing a check included'); renderHomesList();
        }, 'Homes with missing details')) : null,
      ids.length > 1 ? h('div', { class: 'hl-row' }, h('span', { class: 'lbl', text: 'Sort' }),
        segBar([['price', 'Price'], ['dist', 'Distance'], ['new', 'Newest'], ['lot', 'Largest lot']], FS.sort, function (v) {
          setFilter(Object.assign({}, FS, { sort: v })); track('homes/sort-' + v, 'Homes list sorted'); renderHomesList();
        }, 'Sort the homes')) : null,
      h('div', { class: 'hl-row' }, h('span', { class: 'lbl', text: 'Listed' }),
        segBar(FRESH, FS.fresh, function (v) { setFilter(Object.assign({}, FS, { fresh: v })); renderHomesList(); }, 'Listed in the last')),
      coverageNotes().map(function (t) { return h('p', { class: 'note warn', text: t }); }),
      ids.length ? rows : h('div', { class: 'empty' }, h('p', { text: emptyText() }),
        FS.view === 'confirmed' && HOMES.n.verify ? h('button', { type: 'button', onclick: function () {
          setFilter(Object.assign({}, FS, { view: 'verify' })); renderHomesList();
        } }, 'Show the ' + nf(HOMES.n.verify) + ' homes that need a check') : null),
      more,
      goneSwitch(),
      h('div', { class: 'actions' }, ids.length ? showMap : null, copyBtn),
      linkBox,
      h('p', { class: 'note', text: 'Listings: ' + (a && a.label ? a.label : 'around Concord and Clayton') + ', active for sale, from RentCast. New listings are checked every morning' +
        (HOMES.updated ? ' (last ' + fmtStamp(HOMES.updated) + ')' : '') + ' and marked NEW for ' + freshLabel(CFG.newDays) + '; the full list, which drops homes no longer for sale, is refreshed about weekly' +
        (HOMES.full ? ' (last ' + fmtStamp(HOMES.full) + ')' : '') + '. Outside that area this free version has no listings, ' +
        'which doesn’t mean nothing is for sale there. Pending and contingent status isn’t in this data; confirm on Zillow or with the listing agent.' }));
    openPanel(node);
    $('panel').classList.remove('tall');
  }

  function goneSwitch() {
    var n = 0;
    HOMES.rows.forEach(function (r) { var c = checksFor(r); if (c.status === 'pending' || c.status === 'sold') n++; });
    if (!n) return null;
    var hide = FS.gone !== 'show';
    return h('p', { class: 'note' }, (hide ? nf(n) + (n === 1 ? ' home you marked pending or sold is hidden. ' : ' homes you marked pending or sold are hidden. ')
        : nf(n) + (n === 1 ? ' home you marked pending or sold is shown. ' : ' homes you marked pending or sold are shown. ')),
      h('button', { type: 'button', class: 'linkbtn', onclick: function () { setFilter(Object.assign({}, FS, { gone: hide ? 'show' : 'hide' })); renderHomesList(); } }, hide ? 'Show them' : 'Hide them'));
  }

  /* ---- filter editor */
  function showFilterEditor() {
    track('homes/filters', 'Home filters opened');
    PICK = false;
    if (!HOMES.on) setHomesOn(true);
    return loadHomes().then(function () { renderFilterEditor(); });
  }
  function toggleChips(opts, cur, onChange, label) {
    var box = h('div', { class: 'tchips', role: 'group', 'aria-label': label }), sel = cur.slice();
    opts.forEach(function (o) {
      var b = h('button', { type: 'button', class: 'tchip', 'aria-pressed': String(sel.indexOf(o[0]) >= 0) }, o[2] || null, o[1],
        o[3] != null ? h('small', { text: String(o[3]) }) : null);
      b.addEventListener('click', function () {
        var k = sel.indexOf(o[0]);
        if (k >= 0) sel.splice(k, 1); else sel.push(o[0]);
        b.setAttribute('aria-pressed', String(k < 0));
        onChange(sel.slice());
      });
      box.appendChild(b);
    });
    return box;
  }
  /* ---- number fields. Each parser returns { v, note } or { err }. A value the field can't use clears the field and the
     filter and says why; a value it reads differently from how it was typed (650 -> $650,000) says how it was read. */
  function parseNum(raw) {
    var t = String(raw).toLowerCase().replace(/[$\s]/g, '').replace(/,(?=\d{3}(\D|$))/g, '').replace(/,/g, '.');
    var m = t.match(/^(\d+(?:\.\d+)?|\.\d+)(k|m|mi|miles?|ac|acres?|sq\.?ft|sqft|sf)?\.?$/);
    return m ? { n: parseFloat(m[1]), unit: m[2] || '' } : null;
  }
  function parsePrice(raw) {
    var a = parseNum(raw);
    if (!a || (a.unit && a.unit !== 'k' && a.unit !== 'm')) return { err: 'Type a price like 650000, 650k or 1.2m.' };
    var n = Math.floor(a.n * (a.unit === 'k' ? 1e3 : a.unit === 'm' ? 1e6 : a.n < 100 ? 1e6 : a.n < 10000 ? 1e3 : 1));   /* 1.2 = $1.2M, 650 = $650K */
    if (n < 10000 || n > 100000000) return { err: 'Enter a price from $10,000 to $100,000,000.' };
    return { v: n, note: n !== a.n ? 'Read as ' + money(n) + '.' : '' };
  }
  function parseMiles(raw) {
    var a = parseNum(raw);
    if (!a || (a.unit && !/^mi/.test(a.unit))) return { err: 'Type miles like 6 or 7.5.' };
    if (a.n < 0.1 || a.n > 100) return { err: 'Enter a distance from 0.1 to 100 miles.' };
    return { v: Math.round(a.n * 10) / 10, note: Math.round(a.n * 10) / 10 !== a.n ? 'Read as ' + Math.round(a.n * 10) / 10 + ' miles.' : '' };
  }
  function parseLot(raw) {
    var a = parseNum(raw);
    if (!a || (a.unit && !/^(ac|k|sq|sf)/.test(a.unit))) return { err: 'Type square feet like 6000 or 6k, or acres like 0.25.' };
    var acres = /^ac/.test(a.unit) || (!a.unit && a.n < 100);                                 /* small numbers are acres */
    var n = Math.round(acres ? a.n * 43560 : a.n * (a.unit === 'k' ? 1000 : 1));
    if (n < 100 || n > 50000000) return { err: 'Enter a lot of at least 100 square feet (0.01 acre).' };
    return { v: n, note: acres ? 'Read as ' + nf(n) + ' sq ft (' + a.n + (a.n === 1 ? ' acre).' : ' acres).') : (n !== a.n ? 'Read as ' + nf(n) + ' sq ft.' : '') };
  }
  function parseSqft(raw) {
    var a = parseNum(raw);
    if (!a || (a.unit && !/^(k|sq|sf)/.test(a.unit))) return { err: 'Type square feet like 1800 or 1.8k.' };
    var n = Math.round(a.n * (a.unit === 'k' || (!a.unit && a.n < 100) ? 1000 : 1));          /* 1.8 = 1,800 sq ft */
    if (n < 100 || n > 100000) return { err: 'Enter a home size from 100 to 100,000 square feet.' };
    return { v: n, note: n !== a.n ? 'Read as ' + nf(n) + ' sq ft.' : '' };
  }
  function numField(val, ph, label, onSet, unit, parse, fmt) {
    fmt = fmt || nf;
    var inp = h('input', { type: 'text', inputmode: 'decimal', enterkeyhint: 'done', autocomplete: 'off', placeholder: ph, 'aria-label': label,
      value: val ? fmt(val) : '' });
    var msg = h('div', { class: 'ferr', 'aria-live': 'polite' });
    var commit = function () {
      var raw = String(inp.value).trim();
      if (!raw) { msg.textContent = ''; onSet(0); return; }
      var r = parse(raw);
      if (r.err) { inp.value = ''; msg.textContent = r.err; msg.className = 'ferr bad'; onSet(0); return; }
      inp.value = fmt(r.v); msg.textContent = r.note || ''; msg.className = 'ferr';
      onSet(r.v);
    };
    inp.addEventListener('change', commit);
    inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } });
    return h('div', { class: 'numwrap' },
      h('label', { class: 'numf' }, unit === '$' ? h('span', { class: 'u', text: '$' }) : null, inp, unit && unit !== '$' ? h('span', { class: 'u', text: unit }) : null),
      msg);
  }
  function renderFilterEditor() {
    var scroll = $('panel').hidden ? 0 : $('panel-body').scrollTop;
    var countBtn = h('button', { class: 'btn-main', type: 'button', onclick: function () { showHomesList({ quiet: true }); } });
    var upd = function () { countBtn.textContent = 'Show ' + nf(HOMES.shown) + (HOMES.shown === 1 ? ' home' : ' homes'); };
    var change = function (patch) { setFilter(Object.assign({}, FS, patch)); upd(); };
    var sec = function (title, help) {
      var kids = Array.prototype.slice.call(arguments, 2);
      return h('div', { class: 'fe-sec' }, h('div', { class: 'fe-h', text: title }), help ? h('div', { class: 'fe-help', text: help }) : null, kids);
    };
    var cityOpts = HOMES.cities.map(function (c) { return [c.key, c.name, null, c.n]; });
    var unknownCities = FS.cities.filter(function (k) { return !HOMES.cityName[k]; });
    unknownCities.forEach(function (k) { cityOpts.push([k, cityName(k), null, 0]); });
    var bandOpts = ORDER.map(function (b) { return [b, BANDS[b].label, h('span', { class: 'dot', style: 'background:' + BANDS[b].color })]; });
    var DSTEPS = [0, 6, 10], distSeg, distCustom;
    var markDist = function (v) { Array.prototype.forEach.call(distSeg.children, function (x, k) { x.setAttribute('aria-pressed', String(DSTEPS[k] === v)); }); };
    distCustom = numField(DSTEPS.indexOf(FS.dist) < 0 ? FS.dist : 0, 'Other', 'Distance in miles', function (v) {
      change({ dist: v }); markDist(v);
    }, 'mi', parseMiles, String);
    distSeg = segBar([[0, 'Off'], [6, '6 mi'], [10, '10 mi']], DSTEPS.indexOf(FS.dist) >= 0 ? FS.dist : 'x', function (v) {
      change({ dist: v });
      distCustom.querySelector('input').value = ''; distCustom.querySelector('.ferr').textContent = '';
    }, 'Distance limit');
    var centerBox = h('div', { class: 'center-box' });
    var fillCenter = function () {
      centerBox.replaceChildren();
      var msg = h('p', { class: 'note' });
      var gps = h('button', { type: 'button', text: 'Use my location' });
      gps.addEventListener('click', function () {
        if (!navigator.geolocation) { msg.textContent = 'This browser can’t share its location.'; return; }
        gps.textContent = 'Finding your location…';
        navigator.geolocation.getCurrentPosition(function (pos) {
          setCenter({ ll: [pos.coords.longitude, pos.coords.latitude], label: 'My location', src: 'gps' }, true);
          track('center/gps', 'Home-search center set from the device location');
          renderFilterEditor();
        }, function (err) {
          gps.textContent = 'Use my location';
          msg.textContent = err && err.code === 1 ? 'Location permission was declined. Use an address or tap the map instead.' : 'Your location could not be found. Use an address or tap the map instead.';
        }, { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 });
      });
      var pick = h('button', { type: 'button', text: 'Tap the map', onclick: startPick });
      var useAddr = LAST_ADDR ? h('button', { type: 'button', onclick: function () {
        setCenter({ ll: LAST_ADDR.ll, label: LAST_ADDR.label, src: 'address' }, true);
        track('center/address', 'Home-search center set from a searched address');
        renderFilterEditor();
      } }, 'Use ' + LAST_ADDR.label.split(',')[0]) : null;
      add(centerBox, [
        h('div', { class: 'center-now' }, CTR
          ? [h('span', { class: 'cdot' }), h('span', null, h('b', { text: CTR.label }),
              h('small', { text: CTR.src === 'link' ? 'From a shared link, not saved' : ('Saved on this device' + (CTR.at ? ' · ' + fmtDate(CTR.at) : '')) }))]
          : h('span', { class: 'muted', text: 'No center yet. Distance and distance sorting need one.' })),
        h('div', { class: 'examples' }, gps, useAddr, pick,
          CTR && CTR.src === 'link' ? h('button', { type: 'button', onclick: function () {
            setCenter({ ll: CTR.ll, label: 'Center from a shared link', src: 'kept' }, true); renderFilterEditor();
          } }, 'Keep this center') : null,
          CTR ? h('button', { type: 'button', onclick: function () {
            if (CTR.src === 'link') { CTR = ownCenter(); recompute(); syncUrl(); }   /* the visitor's own saved center is never erased here */
            else { setCenter(null, true); track('center/clear', 'Home-search center cleared'); }
            renderFilterEditor();
          } }, CTR.src === 'link' && ownCenter() ? 'Use my saved center' : 'Clear') : null),
        LAST_ADDR ? null : h('p', { class: 'note', text: 'To use an address: search it in the box at the top, then tap “Use as home-search center” on its card.' }),
        msg]);
    };
    fillCenter();
    var node = h('div', { class: 'fe' },
      h('button', { class: 'back', type: 'button', onclick: function () { showHomesList({ quiet: true }); } }, '← Homes list'),
      h('div', { class: 'eyebrow', text: 'Filter homes for sale' }),
      h('p', { class: 'fe-intro', text: FROM_LINK ? 'You’re changing filters that came from a link. Changes apply to this visit; use “Keep as my filters” in the list to save them.'
        : 'Everything starts open. Each filter you set narrows the homes on the map, in the list and in tract cards. Your choices stay on this device.' }),
      sec('Home type', 'None selected means every type.', toggleChips(HTYPES.map(function (t) { return [t[0], t[2]]; }), FS.types, function (v) { change({ types: v }); }, 'Home types')),
      sec('Bedrooms', null, segBar([[0, 'Any'], [1, '1+'], [2, '2+'], [3, '3+'], [4, '4+'], [5, '5+']], FS.beds, function (v) { change({ beds: v }); }, 'Minimum bedrooms')),
      sec('Bathrooms', null, segBar([[0, 'Any'], [1, '1+'], [1.5, '1.5+'], [2, '2+'], [3, '3+'], [4, '4+']], FS.baths, function (v) { change({ baths: v }); }, 'Minimum bathrooms')),
      sec('Highest price', 'Type it in full or short: 650000, 650k, 650 or 1.2m.', numField(FS.max, 'No limit', 'Highest price in dollars', function (v) { change({ max: v }); }, '$', parsePrice),
        toggleChips([['over', 'Also show homes above this price, labeled']], FS.over ? ['over'] : [], function (v) { change({ over: v.length > 0 }); }, 'Above-budget homes')),
      sec('Cities', 'None selected means every city. The number is how many homes are listed there.',
        toggleChips(cityOpts, FS.cities, function (v) { change({ cities: v }); }, 'Cities')),
      sec('Tract colors', 'None selected means every color. Gray tracts are open to NACA buyers at or below 120% of the area median.',
        toggleChips(bandOpts, FS.tracts, function (v) { change({ tracts: v }); }, 'Tract colors')),
      sec('Newly listed', 'Homes put on the market in the last few days or weeks. On the map, new listings are marked NEW for ' + freshLabel(CFG.newDays) + ', or BACK when a home returns to the market.',
        segBar(FRESH, FS.fresh, function (v) { change({ fresh: v }); }, 'Listed in the last')),
      sec('Distance from your center', null,
        h('div', { class: 'seg-row' }, distSeg, distCustom),
        centerBox),
      sec('Must-haves that need checking', 'Garage and pool aren’t in the listing data, and HOA fees are often missing. Homes with these details unknown are marked “needs a check”; record what you find on each home’s card.',
        h('div', { class: 'fe-sub', text: 'Enclosed garage spaces (not driveway)' }),
        segBar([[0, 'Any'], [1, '1+'], [2, '2+'], [3, '3+']], FS.garage, function (v) { change({ garage: v }); }, 'Minimum garage spaces'),
        toggleChips([['hoa', 'No HOA'], ['pool', 'No pool']], [FS.hoa ? 'hoa' : null, FS.pool ? 'pool' : null].filter(Boolean), function (v) {
          change({ hoa: v.indexOf('hoa') >= 0 ? 'none' : '', pool: v.indexOf('pool') >= 0 ? 'none' : '' });
        }, 'No HOA, no pool')),
      sec('Size', 'Square feet, or acres for the lot (0.25 = a quarter acre). Lot size alone doesn’t tell you whether the yard is usable.',
        h('div', { class: 'fe-two' },
          h('div', null, h('div', { class: 'fe-sub', text: 'Smallest lot' }), numField(FS.lot, 'Any', 'Smallest lot in square feet or acres', function (v) { change({ lot: v }); }, 'sq ft', parseLot)),
          h('div', null, h('div', { class: 'fe-sub', text: 'Smallest home' }), numField(FS.sqft, 'Any', 'Smallest home in square feet', function (v) { change({ sqft: v }); }, 'sq ft', parseSqft)))),
      sec('Homes with missing details', null, segBar([['verify', 'Include, marked'], ['confirmed', 'Confirmed only']], FS.view, function (v) { change({ view: v }); }, 'Homes with missing details')),
      h('div', { class: 'fe-foot' }, countBtn,
        h('button', { type: 'button', onclick: function () { setFilter(filterDefaults()); track('search/reset', 'Home filters reset'); renderFilterEditor(); } }, 'Reset filters'),
        h('button', { type: 'button', onclick: showSaved }, 'Save…')));
    upd();
    openPanel(node);
    $('panel').classList.add('tall');
    $('panel-body').scrollTop = scroll;
  }
  function startPick() {
    PICK = true;
    openPanel(h('div', { class: 'msg' }, h('h3', { text: 'Tap the map to set your center' }),
      h('p', { text: 'Move and zoom the map as needed, then tap the spot. The center stays on this device.' }),
      h('div', { class: 'examples' }, h('button', { type: 'button', onclick: function () { PICK = false; renderFilterEditor(); } }, 'Cancel'))));
  }

  /* ---- backup and restore of what this device saved (saved searches, home checks, filters, center, income ranges) */
  function backupData() {                               /* read from storage, the source of truth (another tab may have saved since) */
    var sv = lsGet(LS.saved, null) || {};
    return { app: 'naca-map', v: 1, exported: localDay(), filter: ownFilter(), saved: { cur: sv.cur || '', items: Array.isArray(sv.items) ? sv.items : [] },
      center: ownCenter(), income: lsGet(LS.income, {}) || {}, checks: lsGet(LS.checks, {}) || {} };
  }
  function cleanChecks(o) {
    var out = {};
    if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
    Object.keys(o).slice(0, 5000).forEach(function (k) {
      var c = o[k], x = {};
      if (!c || typeof c !== 'object' || k.length > 300) return;
      if ([0, 1, 2, 3].indexOf(c.garage) >= 0) x.garage = c.garage;
      if (c.pool === true || c.pool === false) x.pool = c.pool;
      if (c.hoa === 'none' || c.hoa === 'yes') x.hoa = c.hoa;
      if (c.yard === 'good' || c.yard === 'poor') x.yard = c.yard;
      if (['active', 'pending', 'sold'].indexOf(c.status) >= 0) x.status = c.status;
      if (typeof c.note === 'string' && c.note.trim()) x.note = c.note.trim().slice(0, 500);
      if (typeof c.url === 'string' && /^https?:\/\/\S+$/i.test(c.url)) x.url = c.url.slice(0, 300);
      if (Object.keys(x).length) { x.at = /^\d{4}-\d\d-\d\d$/.test(c.at) ? c.at : localDay(); out[k] = x; }
    });
    return out;
  }
  /* Restoring adds the backup's saved searches and home checks (a newer check wins) and takes its filters, center and
     income ranges. Nothing already saved is deleted. */
  function restoreBackup(text) {
    var d;
    try { d = JSON.parse(String(text).trim()); } catch (e) { return { err: 'That text isn’t a backup from this map.' }; }
    if (!d || d.app !== 'naca-map' || d.v !== 1) return { err: 'That text isn’t a backup from this map.' };
    var items = d.saved && Array.isArray(d.saved.items) ? d.saved.items : [], added = 0, checks = 0;
    items.filter(function (x) { return x && x.id && x.name; }).slice(0, 50).forEach(function (x) {
      if (SAVED.items.some(function (y) { return y.id === String(x.id); })) return;
      SAVED.items.push({ id: String(x.id).slice(0, 40), name: String(x.name).slice(0, 60), f: normFilter(x.f), at: String(x.at || '').slice(0, 10) });
      added++;
    });
    SAVED.items = SAVED.items.slice(0, 50);
    storeSaved();
    var ck = cleanChecks(d.checks);
    Object.keys(ck).forEach(function (k) { var cur = CHK[k]; if (!cur || !cur.at || ck[k].at >= cur.at) { CHK[k] = ck[k]; checks++; } });
    lsSet(LS.checks, CHK);
    if (d.filter && typeof d.filter === 'object') { lsSet(LS.filter, normFilter(d.filter)); if (!FROM_LINK) FS = ownFilter(); }
    if (d.center && validLL(d.center.ll)) {
      lsSet(LS.center, { ll: [Number(d.center.ll[0]), Number(d.center.ll[1])], label: String(d.center.label || 'Saved center').slice(0, 160),
        src: String(d.center.src || 'backup').slice(0, 12), at: String(d.center.at || '').slice(0, 10) });
      if (!CTR || CTR.src !== 'link') CTR = ownCenter();
    }
    if (d.income && typeof d.income === 'object') {
      Object.keys(d.income).forEach(function (k) { if (/^\d{5}:\d{4}$/.test(k) && IB.indexOf(d.income[k]) > 0) INC[k] = d.income[k]; });
      lsSet(LS.income, INC);
    }
    recompute(); syncUrl();
    return { added: added, checks: checks };
  }
  function backupBox() {
    var json = function () { return JSON.stringify(backupData()); };
    var msg = h('p', { class: 'note', 'aria-live': 'polite' });
    var copy = h('button', { type: 'button', text: 'Copy backup' });
    copy.addEventListener('click', function () { copyText(json(), copy); track('search/backup', 'Saved data backed up'); });
    var dl = h('button', { type: 'button', text: 'Download backup file' });
    dl.addEventListener('click', function () {
      try {
        var a = document.createElement('a'), url = URL.createObjectURL(new Blob([json()], { type: 'application/json' }));
        a.href = url; a.download = 'naca-map-backup-' + localDay() + '.json';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
        track('search/backup', 'Saved data backed up');
      } catch (e) { msg.textContent = 'This browser can’t download the file. Use “Copy backup” instead.'; }
    });
    var area = h('textarea', { rows: '3', placeholder: 'Paste a backup here', 'aria-label': 'Paste a backup to restore' });
    var file = h('input', { type: 'file', accept: '.json,application/json,text/plain', 'aria-label': 'Choose a backup file' });
    var run = function (text) {
      var r = restoreBackup(text);
      msg.textContent = r.err ? r.err : 'Restored: ' + r.added + (r.added === 1 ? ' saved search' : ' saved searches') + ' added, ' +
        r.checks + (r.checks === 1 ? ' home check' : ' home checks') + ' taken, and the backup’s filters, center and income ranges.';
      if (!r.err) { track('search/restore', 'Saved data restored'); area.value = ''; }
    };
    file.addEventListener('change', function () {
      var f = file.files && file.files[0];
      if (!f) return;
      if (f.size > 2e6) { msg.textContent = 'That file is too large to be a backup from this map.'; return; }
      f.text().then(run, function () { msg.textContent = 'The file could not be read.'; });
    });
    return h('div', { class: 'fe-sec' }, h('div', { class: 'fe-h', text: 'Back up your saved data' }),
      h('p', { class: 'fe-help', text: 'All of this lives only in this browser. Safari can erase it after about a week of using Safari without opening this map, and a Home Screen icon keeps its own separate copy, which goes away if you remove the icon. Copy a backup now and then, for example into Notes or an email to yourself. It includes your center point and notes, so keep it private.' }),
      h('div', { class: 'examples' }, copy, dl),
      h('details', { class: 'restore' }, h('summary', { text: 'Restore from a backup' }),
        h('p', { class: 'fe-help', text: 'Adds the backup’s saved searches and home checks (a newer check wins) and takes its filters, center and income ranges. Nothing saved here is deleted.' }),
        area, h('div', { class: 'examples' }, h('button', { type: 'button', text: 'Restore', onclick: function () { run(area.value); } }), file)),
      msg);
  }

  /* ---- saved searches (this device only) */
  function showSaved() {
    track('search/saved-open', 'Saved searches opened');
    var cur = SAVED.items.filter(function (x) { return x.id === SAVED.cur; })[0];
    var nameDefault = 'My saved search' + (SAVED.items.some(function (x) { return x.name === 'My saved search'; }) ? ' ' + (SAVED.items.length + 1) : '');
    var nameIn = h('input', { type: 'text', maxlength: '60', value: nameDefault, 'aria-label': 'Name for this search', enterkeyhint: 'done' });
    var saveBtn = h('button', { class: 'btn-main', type: 'button', text: 'Save' });
    saveBtn.addEventListener('click', function () {
      var name = nameIn.value.trim().slice(0, 60) || 'My saved search';
      var item = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: name, f: normFilter(FS), at: localDay() };
      SAVED.items.unshift(item); SAVED.items = SAVED.items.slice(0, 50); SAVED.cur = item.id;
      storeSaved();
      track('search/save', 'Search saved on this device');
      showSaved();
    });
    var rows = SAVED.items.map(function (x) {
      var row = h('div', { class: 'srow' });
      var paint = function () {
        var del = h('button', { type: 'button', class: 'icon', 'aria-label': 'Delete ' + x.name, text: '×' });
        del.addEventListener('click', function () {
          if (del.dataset.arm) {
            SAVED.items = SAVED.items.filter(function (y) { return y.id !== x.id; });
            if (SAVED.cur === x.id) SAVED.cur = '';
            storeSaved(); showSaved();
          } else { del.dataset.arm = '1'; del.textContent = 'Delete?'; del.classList.add('arm'); setTimeout(function () { if (del.isConnected) { delete del.dataset.arm; del.textContent = '×'; del.classList.remove('arm'); } }, 3500); }
        });
        row.replaceChildren(
          h('button', { type: 'button', class: 'sload', onclick: function () {
            if (FROM_LINK) { rememberLink(LINK && LINK.key); FROM_LINK = false; LINKURL = null; if (CTR && CTR.src === 'link') CTR = ownCenter(); }
            setFilter(x.f); SAVED.cur = x.id; storeSaved(); syncUrl(); track('search/load', 'Saved search loaded'); showHomesList({ quiet: true });
          } }, h('b', { text: x.name + (x.id === SAVED.cur ? ' · in use' : '') }), h('small', { text: filterSummary(x.f).join(' · ') || 'No filters (all homes)' })),
          h('button', { type: 'button', class: 'icon', 'aria-label': 'Rename ' + x.name, text: '✎', onclick: function () {
            var inp = h('input', { type: 'text', maxlength: '60', value: x.name, 'aria-label': 'New name' });
            var ok = function () { x.name = inp.value.trim().slice(0, 60) || x.name; storeSaved(); paint(); };
            inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') ok(); if (e.key === 'Escape') paint(); });
            row.replaceChildren(inp, h('button', { type: 'button', text: 'OK', onclick: ok }), h('button', { type: 'button', text: 'Cancel', onclick: paint }));
            inp.focus();
          } }), del);
      };
      paint();
      return row;
    });
    var clearBtn = h('button', { type: 'button', class: 'danger', text: 'Clear everything saved on this device' });
    clearBtn.addEventListener('click', function () {
      if (!clearBtn.dataset.arm) {
        clearBtn.dataset.arm = '1';
        clearBtn.textContent = 'Tap again to clear saved searches, filters, center, income bands and home checks';
        setTimeout(function () { if (clearBtn.isConnected) { delete clearBtn.dataset.arm; clearBtn.textContent = 'Clear everything saved on this device'; } }, 5000);
        return;
      }
      [LS.filter, LS.saved, LS.center, LS.income, LS.checks, LS.links].forEach(function (k) { lsSet(k, null); });
      SAVED = { items: [], cur: '' }; CTR = null; INC = {}; CHK = {}; FROM_LINK = false; LINK = null; LINKURL = null;
      setFilter(filterDefaults(), { persist: false });
      syncUrl();
      track('search/clear-device', 'Saved searches cleared from a device');
      showSaved();
    });
    var node = h('div', { class: 'saved' },
      h('button', { class: 'back', type: 'button', onclick: function () { showHomesList({ quiet: true }); } }, '← Homes list'),
      h('div', { class: 'eyebrow', text: 'Saved searches' }),
      h('p', { class: 'fe-intro', text: 'Saved in this browser only: not shared, not synced and never sent anywhere. Another person or device starts with no filters. Back up below.' }),
      h('div', { class: 'fe-sec' }, h('div', { class: 'fe-h', text: 'Save the current filters' }),
        h('div', { class: 'fchips' }, (filterSummary(FS).length ? filterSummary(FS) : ['No filters (all homes)']).map(function (s) { return h('span', { class: 'fchip', text: s }); })),
        h('div', { class: 'save-row' }, nameIn, saveBtn),
        cur && !sameFilter(cur.f, FS) ? h('button', { type: 'button', class: 'linkbtn', onclick: function () {
          cur.f = normFilter(FS); cur.at = localDay(); storeSaved(); track('search/update', 'Saved search updated'); showSaved();
        } }, 'Or update “' + cur.name + '” with these filters') : null),
      rows.length ? h('div', { class: 'fe-sec' }, h('div', { class: 'fe-h', text: 'Your saved searches' }), rows)
        : h('p', { class: 'note', text: 'No saved searches yet.' }),
      backupBox(),
      h('div', { class: 'fe-sec' }, h('div', { class: 'fe-h', text: 'Shared device?' }),
        h('p', { class: 'fe-help', text: '“Reset filters” only clears the current filters. This clears everything this map has saved in this browser.' }), clearBtn));
    openPanel(node);
    $('panel').classList.remove('tall');
  }

  /* ---- home card */
  function homeStatusRefresh(i) {
    var box = $('home-status');
    if (!box || HOMES.cardFor !== i) return;
    var e = HOMES.res[i], act = activeKeys(FS).length, kids = [];
    if (e && (act || e.gone)) {
      if (e.st === 'match') kids.push(h('div', { class: 'hs ok', text: '✓ Matches your filters' + (e.over ? ', above your budget' : '') }));
      else if (e.st === 'verify') kids.push(h('div', { class: 'hs q', text: 'Needs a check: ' + listWords(e.unk.map(function (k) { return CRIT_LABEL[k]; })) +
        (FS.view === 'confirmed' ? '. Hidden by “Confirmed only”.' : '. Record what you find below.') }));
      else kids.push(h('div', { class: 'hs no', text: 'Outside your filters: ' + listWords(e.fail.map(function (k) { return failText(k, FS); })) + '. It’s not shown on the map.' }));
    }
    if (e && e.d != null) kids.push(h('div', { class: 'hs', text: e.d.toFixed(1) + ' mi from your center' }));
    var r = HOMES.rows[i], m = homeMsa(r), ib = m ? incomeFor(m) : null, res = nacaRule(ib, r[HF.band]);
    if (res) kids.push(h('div', { class: 'hs naca ' + res.geo, text: ruleText(res) }));
    box.replaceChildren.apply(box, kids);
    box.hidden = !kids.length;
  }
  function checksBlock(i) {
    var r = HOMES.rows[i], key = homeKey(r), c = Object.assign({}, checksFor(r));
    var e = HOMES.res[i], open = !!(e && e.st === 'verify');
    var wrap = h('div', { class: 'checks' }), body = h('div', { class: 'ck-body', hidden: !open });
    var sumText = function () {
      var s = [];
      if (typeof c.garage === 'number') s.push(c.garage === 0 ? 'no garage' : (c.garage === 3 ? '3+' : c.garage) + '-car garage');
      if (c.pool === true) s.push('pool'); if (c.pool === false) s.push('no pool');
      if (c.hoa === 'none') s.push('no HOA'); if (c.hoa === 'yes') s.push('has HOA');
      if (c.yard === 'good') s.push('good yard'); if (c.yard === 'poor') s.push('yard not good');
      if (c.status === 'active') s.push('still for sale'); if (c.status === 'pending') s.push('pending'); if (c.status === 'sold') s.push('sold or off market');
      if (c.note) s.push('note');
      return s.length ? s.join(' · ') + (c.at ? ' · ' + fmtDate(c.at) : '') : 'nothing recorded yet';
    };
    var head = h('button', { type: 'button', class: 'ck-head', 'aria-expanded': String(open) });
    var paintHead = function () { head.replaceChildren(h('b', { text: 'Your checks' }), h('span', { text: sumText() }), h('i', { class: 'chev' })); };
    head.addEventListener('click', function () { body.hidden = !body.hidden; head.setAttribute('aria-expanded', String(!body.hidden)); });
    var save = function (patch) {
      Object.keys(patch).forEach(function (k) { if (patch[k] === null || patch[k] === '') delete c[k]; else c[k] = patch[k]; });
      delete c.at;
      if (key !== addrKey(r)) delete CHK[addrKey(r)];
      if (Object.keys(c).length) { c.at = localDay(); CHK[key] = c; } else delete CHK[key];
      lsSet(LS.checks, CHK);
      track('homes/check', 'Visitor recorded a home check', true);
      paintHead();
      recompute();
    };
    var row = function (label, opts, cur, fn) { return h('div', { class: 'ck-row' }, h('span', { class: 'lbl', text: label }), segBar(opts, cur, fn, label)); };
    var note = h('textarea', { rows: '2', maxlength: '500', placeholder: 'Notes: flooring, freeway access, yard size…', 'aria-label': 'Your notes about this home' });
    note.value = c.note || '';
    note.addEventListener('change', function () { save({ note: note.value.trim().slice(0, 500) }); });
    var url = h('input', { type: 'url', maxlength: '300', placeholder: 'Where you checked (link, optional)', 'aria-label': 'Where you checked', value: c.url || '' });
    url.addEventListener('change', function () { var v = url.value.trim(); save({ url: /^https?:\/\/\S+$/i.test(v) ? v.slice(0, 300) : '' }); if (!/^https?:\/\//i.test(v)) url.value = ''; });
    add(body, [
      row('Enclosed garage', [['', 'Not checked'], [0, 'None'], [1, '1'], [2, '2'], [3, '3+']], typeof c.garage === 'number' ? c.garage : '', function (v) { save({ garage: v === '' ? null : Number(v) }); }),
      row('Pool', [['', 'Not checked'], ['no', 'No pool'], ['yes', 'Pool']], c.pool === true ? 'yes' : c.pool === false ? 'no' : '', function (v) { save({ pool: v === '' ? null : v === 'yes' }); }),
      row('HOA', [['', 'Not checked'], ['none', 'No HOA'], ['yes', 'Has HOA']], c.hoa || '', function (v) { save({ hoa: v || null }); }),
      row('Yard', [['', 'Not checked'], ['good', 'Good'], ['poor', 'Not good']], c.yard || '', function (v) { save({ yard: v || null }); }),
      row('Listing status', [['', 'Not checked'], ['active', 'For sale'], ['pending', 'Pending'], ['sold', 'Sold or off market']], c.status || '', function (v) { save({ status: v || null }); }),
      note, url,
      h('p', { class: 'note', text: 'Saved only on this device and used only by your filters. It doesn’t change the listing for anyone else. Count enclosed garage spaces only, not driveway or street parking. Homes you mark pending or sold are hidden from your results; the list can show them again.' })]);
    paintHead();
    add(wrap, [head, body]);
    return wrap;
  }
  function newLine(r) {
    var k = newKind(r), a = newAge(r), d = listedOn(r);
    if (!k) return null;
    return h('div', { class: 'newline' }, h('span', { class: 'nbadge', text: k === 2 ? 'BACK' : 'NEW' }),
      h('span', { text: (k === 2 ? 'Back on the market ' : 'Listed ') + agoText(a) + (d ? ' (' + fmtDate(d) + ')' : '') +
        (k === 2 ? '. Listed before on ' + fmtDate(r[HF.prev]) + '.' : '') }));
  }
  function showHome(i, o) {
    o = o || {};
    var r = HOMES.rows[i];
    if (!r) return;
    var f = function (k) { return HF[k] == null ? null : r[HF[k]]; };
    var b = f('band'), addr = f('address'), ll = [f('lon'), f('lat')], e = HOMES.res[i];
    var tractBtn = f('tract')
      ? h('button', { class: 'home-tract', type: 'button', onclick: function () {
          showTract(f('tract'), { click: ll, eyebrow: 'Census tract of this home', back: { label: 'Back to the home', fn: function () { showHome(i, o); } } });
        } }, b != null ? chip(b) : null, h('span', { text: 'Tract ' + tractName(f('tract')) + (f('pct') != null ? ' · ' + fmtPct(f('pct')) : '') + ' ›' }))
      : h('p', { class: 'note', text: 'Census tract not matched. Check the address in the FFIEC geocoder.' });
    var st0 = String(f('status') || '');
    var status = (st0 ? (st0 === 'Active' ? 'Active listing' : 'RentCast status: ' + st0)
        : 'Active for sale when the listings were refreshed' + (HOMES.updated ? ' (' + fmtDate(HOMES.updated) + ')' : '')) +
      (f('seen') ? ', last seen by RentCast ' + fmtDate(f('seen')) : '') + '. Pending or contingent status isn’t in this data.';
    var node = h('div', { class: 'home' },
      o.back ? h('button', { class: 'back', type: 'button', onclick: o.back.fn }, '← ' + o.back.label) : null,
      h('div', { class: 'eyebrow', text: 'For sale · ' + [f('type') || 'Home', f('kind')].filter(Boolean).join(' · ') }),
      h('div', { class: 'home-price' + (e && e.over ? ' over' : ''), text: money(f('price')) }),
      e && e.over ? h('span', { class: 'tag over', text: 'Above your budget' }) : null,
      newLine(r),
      h('div', { class: 'home-facts', text: homeFacts(r) }),
      h('div', { class: 'home-addr', text: addr }),
      h('div', { class: 'hstat', id: 'home-status', hidden: true }),
      tractBtn,
      h('dl', { class: 'facts' },
        f('year') ? [h('dt', { text: 'Year built' }), h('dd', { text: String(f('year')) })] : null,
        f('lot') ? [h('dt', { text: 'Lot' }), h('dd', { text: nf(f('lot')) + ' sq ft' })] : null,
        [h('dt', { text: 'HOA' }), h('dd', { text: f('hoa') > 0 ? money(f('hoa')) + ' a month' : 'Unknown (not in the listing data)' })],
        f('listed') ? [h('dt', { text: 'Listed' }), h('dd', { text: fmtDate(f('listed')) + (f('dom') != null ? ' (' + f('dom') + ' days on market)' : '') })] : null,
        f('office') ? [h('dt', { text: 'Listed by' }), h('dd', { text: f('office') })] : null,
        [h('dt', { text: 'Status' }), h('dd', { text: status })]),
      checksBlock(i),
      h('div', { class: 'actions' },
        h('a', { class: 'btn-main', href: zillowUrl(addr), target: '_blank', rel: 'noopener', text: 'Open on Zillow ↗' }),
        h('a', { href: redfinUrl(addr), target: '_blank', rel: 'noopener', text: 'Find on Redfin ↗' }),
        o.back && /homes list/.test(o.back.label) ? null : h('button', { type: 'button', onclick: function () { showHomesList(); } }, 'All homes')),
      h('p', { class: 'note', text: 'Tap the house again to open it on Zillow. Listing details come from RentCast: new listings are checked every morning' +
        (HOMES.updated ? ' (last ' + fmtDate(HOMES.updated) + ')' : '') + ', and the full list, which drops homes no longer for sale, about weekly' +
        (HOMES.full ? ' (last ' + fmtDate(HOMES.full) + ')' : '') + '. Details can be a day or two behind; confirm with the listing agent.' }));
    selHome(isShown(i) ? i : -1);
    openPanel(node);
    $('panel').classList.remove('tall');
    HOMES.cardFor = i;
    homeStatusRefresh(i);
    if (o.fly) flyTo(ll, Math.max(map.getZoom(), 15.2)); else ensureVisible(ll);
    track('homes/open', 'Home for sale opened');
  }
  if (window.NACA_TEST === true) window.__naca = {
    rule: nacaRule, incomeBand: incomeBandOf, tractBand: tractBandOf, miles: miles,
    evalRow: function (r, f, C) { return evalRow(r, -1, Object.assign(filterDefaults(), f), C || null); },
    fields: function () { return Object.assign({}, HF); },
    state: function () { return JSON.parse(JSON.stringify({ fs: FS, center: CTR, shown: HOMES.shown, n: HOMES.n, total: HOMES.rows.length,
      sel: HOMES.sel, card: HOMES.cardFor, fromLink: FROM_LINK, saved: SAVED, income: INC })); },
    listIds: function () { return sortedShown(); }, mapIds: function () { return (HOMES.fcIds || []).slice(); },
    newKind: function (i) { return newKind(HOMES.rows[i]); }, newAge: function (i) { return newAge(HOMES.rows[i]); },
    features: function () { return homesFC().features.map(function (f) { return f.properties; }); },
    mapHas: function (what, id) { return !!(map && (what === 'image' ? map.hasImage(id) : map.getLayer(id))); },
    showHome: function (i) { showHome(i); }, flyTo: function (c, z) { if (map) map.jumpTo({ center: c, zoom: z }); },
    link: function (withCenter) { return filterLink(!!withCenter); }
  };
  /* How much of a tract the listing area covers: 'in', 'part' or 'out'. Outside, the map says nothing about homes for sale. */
  function coverage(t) {
    var a = HOMES.area;
    if (!a || !a.center || !a.radius_mi) return 'out';
    if (!touchesCircle(t, a.center, a.radius_mi * 1609.344)) return 'out';
    var b = t.bbox;
    return [[b[0], b[1]], [b[0], b[3]], [b[2], b[1]], [b[2], b[3]]].every(function (p) { return miles(a.center, p) <= a.radius_mi; }) ? 'in' : 'part';
  }
  function fillHomes(box, t, reopen) {
    loadHomes().then(function () {
      if (!box.isConnected || !HOMES.rows.length) return;
      var all = HOMES.byTract.get(t.id) || [];
      var cov = all.length ? 'in' : coverage(t);
      if (cov === 'out') return;
      var ids = all.filter(isShown).sort(function (a, b) { return HOMES.rows[a][HF.price] - HOMES.rows[b][HF.price]; });
      var act = activeKeys(FS).length;
      var back = { label: 'Back to tract ' + t.t, fn: reopen };
      var title = act && all.length ? ids.length + ' of ' + all.length + ' homes for sale here match your filters'
        : (all.length ? 'Homes for sale in this tract (' + all.length + ')' : 'Homes for sale in this tract');
      box.replaceChildren(h('div', { class: 'homes' },
        h('div', { class: 'homes-h' }, h('span', { svg: HOME_SVG }), title),
        ids.slice(0, 8).map(function (i) { return homeRow(i, back, 'homes/from-tract'); }),
        !all.length ? h('p', { class: 'note', text: cov === 'part'
          ? 'No homes for sale are listed in the part of this tract inside the listing area (' + (HOMES.area.label || '') + ').'
          : 'No homes for sale are listed in this tract right now.' }) : null,
        all.length && !ids.length ? h('p', { class: 'note', text: 'None of them match your filters.' }) : null,
        ids.length > 8 ? h('p', { class: 'note', text: 'Zoom in to see all ' + ids.length + ' on the map.' }) : null,
        act ? h('button', { class: 'linkbtn', type: 'button', onclick: showFilterEditor }, 'Edit home filters') : null));
    });
  }

  /* ------------------------------------------------------------ views */
  function chip(b) {
    return h('span', { class: 'chip', style: 'background:' + BANDS[b].ink }, h('i'), BANDS[b].label);
  }
  /* "Check this tract against your income": the band is kept per FFIEC metro area and data year, on this device only. */
  function incomeBlock(t) {
    var msa = META.msas[t.m], box = h('div', { class: 'mine' }), ok = !!(msa && msa.mfi > 0), key = incomeKey(t.m);
    var render = function (open) {
      var cur = ok ? (INC[key] || '') : '';
      box.replaceChildren();
      if (!ok) { add(box, h('p', { class: 'note', text: 'No FFIEC median income is published for this area, so a personal income check isn’t available here.' })); return; }
      if (!cur && !open) {
        add(box, h('button', { class: 'linkbtn', type: 'button', onclick: function () { render(true); track('income/open', 'Income check opened on a tract card', true); } },
          'Check this tract against your income ›'));
        return;
      }
      var sel = h('select', { 'aria-label': 'Your household income compared with the ' + msa.name + ' area median' });
      IB.forEach(function (v) { var op = h('option', { value: v, text: ibLabel(v, msa.mfi) }); if (v === cur) op.selected = true; sel.appendChild(op); });
      sel.addEventListener('change', function () {
        if (sel.value) INC[key] = sel.value; else delete INC[key];
        lsSet(LS.income, INC);
        track('income/set', 'Income band set or changed', true);
        render(true);
        recompute();
      });
      var res = nacaRule(cur || null, t.b);
      add(box, [h('div', { class: 'mine-h', text: 'Your household income vs. the ' + msa.name + ' area median (FFIEC ' + META.ffiec_year + ')' }), sel,
        res ? h('p', { class: 'mine-res ' + res.geo, text: ruleText(res) })
          : h('p', { class: 'fe-help', text: 'Pick the range NACA confirmed for you, or your best estimate, to see what applies in this tract.' }),
        h('p', { class: 'note', text: 'Saved only on this device, and only for this metro area. Your NACA counselor confirms your qualifying income. This isn’t a loan approval.' })]);
    };
    render(false);
    return box;
  }
  function centerButton(o) {
    var on = CTR && CTR.src === 'address' && CTR.label === o.address;
    var b = h('button', { type: 'button', class: 'cbtn', text: on ? '✓ Home-search center' : 'Use as home-search center' });
    b.addEventListener('click', function () {
      setCenter({ ll: o.point, label: o.address, src: 'address' }, true);
      track('center/address', 'Home-search center set from a searched address');
      b.textContent = '✓ Home-search center';
    });
    return b;
  }
  function tractCard(t, o) {
    o = o || {};
    var B = BANDS[t.b], msa = META.msas[t.m] || null, county = META.counties[t.c].name + ' County';
    var gidCopy = h('button', { class: 'copy', type: 'button', text: 'Copy' });
    gidCopy.addEventListener('click', function () { copyText(t.id, gidCopy); track('tool/copy-geoid', 'Tract number copied'); });
    var shareBtn = h('button', { type: 'button', text: 'Copy link' });
    shareBtn.addEventListener('click', function () { copyText(linkFor(o.query || t.id), shareBtn); track('tool/copy-link', 'Share link copied'); });
    var homesBox = h('div', { class: 'homes-box' });
    var node = h('div', null,
      o.back ? h('button', { class: 'back', type: 'button', onclick: o.back.fn }, '← ' + o.back.label) : null,
      o.address ? h('div', { class: 'addr' },
        h('span', { svg: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 2C7.6 2 4 5.5 4 9.9 4 15.8 12 22 12 22s8-6.2 8-12.1C20 5.5 16.4 2 12 2Z" fill="#dc2626"/><circle cx="12" cy="9.8" r="3" fill="#fff"/></svg>' }),
        h('div', null, o.address, h('small', { text: o.addressNote || 'Located by the U.S. Census Bureau geocoder' }))) : (o.eyebrow ? h('div', { class: 'eyebrow', text: o.eyebrow }) : null),
      chip(t.b),
      h('h2', { class: 'tt', text: 'Census tract ' + t.t }),
      h('div', { class: 'where', text: t.pl + ' · ' + county }),
      h('div', { class: 'pct' }, h('b', { style: 'color:' + B.ink, text: t.p == null ? 'No data' : fmtPct(t.p) }),
        h('span', { text: t.p == null ? 'FFIEC tract income figure' : 'tract income vs. area median' })),
      h('p', { class: 'meaning', text: B.meaning }),
      incomeBlock(t),
      h('dl', { class: 'facts' },
        h('dt', { text: 'Metro area' }), h('dd', { text: msa ? msa.name : '—' }),
        msa && msa.mfi ? [h('dt', { text: 'Area median' }), h('dd', { text: money(msa.mfi) + ' family income (FFIEC ' + META.ffiec_year + ' estimate)' })] : null,
        h('dt', { text: 'GEOID' }), h('dd', null, t.id, gidCopy)),
      homesBox,
      o.radius ? radiusBlock() : null,
      h('div', { class: 'actions' }, shareBtn, o.address && o.point ? centerButton(o) : null,
        h('a', { href: CFG.ffiecUrl, target: '_blank', rel: 'noopener', text: 'FFIEC geocoder ↗' }),
        h('a', { href: CFG.workbookUrl, target: '_blank', rel: 'noopener', text: 'NACA rules (workbook) ↗' })),
      h('p', { class: 'note', text: 'Unofficial. Confirm the tract in the FFIEC geocoder and with your NACA counselor before signing a purchase contract.' }));
    fillHomes(homesBox, t, function () { setSelected(t.id); openPanel(node); });
    return node;
  }
  function radiusBlock() {
    var out = h('div', { class: 'rsum' });
    var seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Radius around this address' });
    [0, 1, 3, 6, 10].forEach(function (mi) {
      var b = h('button', { type: 'button', 'aria-pressed': String(mi === radiusMi), text: mi ? mi + ' mi' : 'Off' });
      b.addEventListener('click', function () {
        Array.prototype.forEach.call(seg.children, function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        setRadius(mi, out);
        if (mi) track('tool/radius-' + mi + 'mi', 'Radius ' + mi + (mi === 1 ? ' mile' : ' miles'));
      });
      seg.appendChild(b);
    });
    return h('div', { class: 'radius' }, h('div', { class: 'lbl', text: 'Show a radius around this address' }), seg, out);
  }

  function showTract(id, o) {
    o = o || {};
    var c = id.slice(2, 5);
    if (!META.counties[c]) { message('Outside coverage', 'Census tract ' + id + ' is not in this map’s 48 counties.'); return Promise.resolve(); }
    return ensureCounty(c).then(function () {
      var t = tractById.get(id);
      if (!t) { message('No land area', 'Census tract ' + tractName(id) + ' is water only, so it is not drawn.'); return; }
      setSelected(id);
      if (o.address && o.point) LAST_ADDR = { ll: o.point, label: o.address };
      var node = tractCard(t, o);
      openPanel(node);
      trackTract(t, o.ev);
      if (o.address) mainView = { label: 'Back to the address', show: function () { setSelected(id); openPanel(node); } };
      if (o.point) flyTo(o.point, Math.max(map.getZoom(), 14.2));
      else if (o.fit) fitTo(t.bbox, 14.5);
      else if (o.click) ensureVisible(o.click);
    });
  }

  function showList(o) {
    var items = o.items.map(function (x) {
      var v = overviewById.get(x[0]) || { p: null, b: 0 };
      return { id: x[0], share: x[1], p: v.p, b: v.b };
    }).filter(function (x) { return overviewById.has(x.id); });
    var sum = { 1: 0, 2: 0, 3: 0, 0: 0 }, cnt = { 1: 0, 2: 0, 3: 0, 0: 0 }, tot = 0;
    items.forEach(function (x) { sum[x.b] += x.share; cnt[x.b]++; tot += x.share; });
    items.sort(function (a, b) { return ORDER.indexOf(a.b) - ORDER.indexOf(b.b) || b.share - a.share; });
    var bar = h('div', { class: 'sumbar', role: 'img', 'aria-label': 'Share of the area in each category' },
      ORDER.filter(function (b) { return sum[b] > 0; }).map(function (b) {
        return h('span', { style: 'width:' + (100 * sum[b] / (tot || 1)).toFixed(2) + '%;background:' + BANDS[b].color });
      }));
    var leg = h('div', { class: 'sumleg' }, ORDER.filter(function (b) { return cnt[b]; }).map(function (b) {
      return h('span', null, h('span', { class: 'dot', style: 'background:' + BANDS[b].color }),
        BANDS[b].label + ': ' + Math.round(100 * sum[b] / (tot || 1)) + '% (' + cnt[b] + ')');
    }));
    var rows = h('div', { class: 'rows' });
    var lastB = null;
    items.forEach(function (x) {
      if (x.b !== lastB) { rows.appendChild(h('div', { class: 'grp', text: BANDS[x.b].label + ' — ' + BANDS[x.b].short })); lastB = x.b; }
      var r = h('button', { class: 'row', type: 'button' },
        h('span', { class: 'sw', style: '--c:' + BANDS[x.b].color }),
        h('span', { class: 'tn' }, 'Tract ' + tractName(x.id), h('small', { text: META.counties[x.id.slice(2, 5)] ? META.counties[x.id.slice(2, 5)].name + ' County' : '' })),
        h('span', { class: 'pv', style: 'color:' + BANDS[x.b].ink, text: fmtPct(x.p) }),
        h('span', { class: 'sh', text: fmtShare(x.share) + ' ' + o.unit }));
      r.addEventListener('click', function () {
        showTract(x.id, { fit: true, query: o.query, ev: 'list', back: { label: 'Back to ' + o.title, fn: function () { render(false); } } });
      });
      rows.appendChild(r);
    });
    var shareBtn = h('button', { type: 'button', text: 'Copy link' });
    shareBtn.addEventListener('click', function () { copyText(linkFor(o.query), shareBtn); track('tool/copy-link', 'Share link copied'); });
    var node = h('div', null,
      h('div', { class: 'eyebrow', text: o.kind }),
      h('div', { class: 'lh', text: o.title }),
      h('div', { class: 'lsub', text: o.note }),
      bar, leg, rows,
      h('div', { class: 'actions' }, shareBtn),
      h('p', { class: 'note', text: 'Percentages after each tract show how much of the ' + o.unitLong + ' it covers. Tap a tract for details.' }));
    function render(refit) { setSelected(null); openPanel(node); if (refit && o.bbox) requestAnimationFrame(function () { fitTo(o.bbox, o.maxZoom || 13.5); }); }
    mainView = { label: 'Back to ' + o.title, show: function () { render(false); } };
    render(true);
  }

  /* ------------------------------------------------------------ search */
  var JS_N = 0;
  function geocode(address) {
    return new Promise(function (resolve, reject) {
      var cb = '__nacaGeo' + (++JS_N) + '_' + Date.now();
      var s = document.createElement('script');
      var finished = false;
      function done(fn, v) {
        if (finished) return; finished = true;
        clearTimeout(timer); window[cb] = function () {}; s.remove(); fn(v);
      }
      var timer = setTimeout(function () { done(reject, new Error('timeout')); }, 15000);
      window[cb] = function (data) { done(resolve, data); };
      s.onerror = function () { done(reject, new Error('network')); };
      s.src = CFG.geocoder + '?address=' + encodeURIComponent(address) + '&benchmark=Public_AR_Current&vintage=Current_Current' +
        '&layers=' + encodeURIComponent('Census Tracts') + '&format=jsonp&callback=' + cb;
      document.head.appendChild(s);
    });
  }
  function normName(s) {
    return s.toLowerCase().replace(/\./g, '').replace(/,?\s*(ca|calif|california)$/, '').replace(/^city of\s+/, '')
      .replace(/^saint\s+/, 'st ').replace(/\s+/g, ' ').trim();
  }
  function rankPlace(a, b) {
    var k = function (p) { return p[1] === 'cdp' ? 1 : 0; };
    var ar = function (p) { return (p[5][2] - p[5][0]) * (p[5][3] - p[5][1]); };
    return k(a) - k(b) || ar(b) - ar(a);
  }
  function parseLatLon(q) {
    var m = q.match(/^\s*(-?\d{1,2}\.\d+)\s*[, ]\s*(-?\d{1,3}\.\d+)\s*$/);
    if (!m) return null;
    var lat = parseFloat(m[1]), lon = parseFloat(m[2]);
    if (lat < 0 && lon > 0) { var t = lat; lat = lon; lon = t; }
    return (lat > 30 && lat < 45 && lon < -110 && lon > -130) ? [lon, lat] : null;
  }

  /* hint (from the address picker): { place } | { ll, label, street } | { ll, label, approx }
     src: how the search started, for the visit stats (typed, link, example, picked-...) */
  function search(raw, hint, src) {
    var q = (raw || '').trim().replace(/\s+/g, ' ');
    if (!q) return;
    clearTimeout(SUG.timer);
    hideSug();
    SUG.seq++;
    $('q').value = q;
    $('q').blur();
    setUrlQuery(q);
    src = INPUT_TITLE[src] ? src : 'typed';
    track('input/' + src, INPUT_TITLE[src]);
    clearPin(); clearRadius(); clearZip(); setSelected(null); mainView = null;
    ready.then(function () { return route(q, hint); }).catch(function (e) {
      if (window.console) console.error(e);
      message('Something went wrong', 'Please try again. If it keeps happening, search by ZIP code.');
    });
  }
  function route(q, hint) {
    if (hint && hint.place) return showPlace(hint.place, q, []);
    if (hint && hint.street) return searchPoint(hint.ll, q, { label: hint.label, note: 'Street location from OpenStreetMap. Add a house number for the exact tract.', ev: 'search/street' });
    if (/^\d{5}(-\d{4})?$/.test(q)) return searchZip(q.slice(0, 5));
    var g = q.replace(/\s/g, '');
    if (/^\d{11}$/.test(g)) return showTract(g, { fit: true, query: g, ev: 'search/geoid' });
    var ll = parseLatLon(q);
    if (ll) return searchPoint(ll, q, { ev: 'search/coords' });
    if (!/\d/.test(q)) return searchPlace(q);
    return searchAddress(q, hint);
  }
  function searchZip(z) {
    busy('Finding ZIP ' + z + '…');
    return loadZips().then(function (Z) {
      var info = Z[z];
      if (!info) {
        var n = parseInt(z, 10);
        var why = (n >= 90000 && n <= 93599) ? 'That ZIP code is in Southern California, outside this map.' : 'That ZIP code is not in the 48 Northern and Central California counties this map covers.';
        track('search/zip-outside/' + z, 'ZIP outside the map · ' + z);
        return message('ZIP ' + z + ' not found', why);
      }
      track('search/zip/' + z, 'ZIP search · ' + z);
      drawZip(z);
      showList({ kind: 'ZIP code area', title: 'ZIP ' + z, query: z, items: info.t, bbox: info.b, unit: 'of ZIP', unitLong: 'ZIP area',
        note: 'Approximate ZIP area (Census ZIP Code Tabulation Area).' + (info.cov < 0.98 ? ' Part of this ZIP lies outside the map’s counties.' : '') });
    });
  }
  function searchPlace(q) {
    busy('Finding ' + q + '…');
    return loadPlaces().then(function (P) {
      var n = normName(q);
      var hits = P.filter(function (p) { return normName(p[0]) === n; }).sort(rankPlace);
      if (hits.length) return showPlace(hits[0], q, hits.slice(1));
      var sugg = n.length >= 2 ? P.filter(function (p) { return normName(p[0]).indexOf(n) === 0; }).sort(rankPlace).slice(0, 8) : [];
      if (!sugg.length && n.length >= 4) sugg = P.filter(function (p) { return normName(p[0]).indexOf(n) > 0; }).sort(rankPlace).slice(0, 6);
      if (sugg.length) {
        track('search/did-you-mean', 'City name not exact, choices shown');
        return message('Did you mean…', 'No city or community is named exactly “' + q + '”. Choose one:',
          h('div', { class: 'examples' }, sugg.map(function (p) {
            return h('button', { type: 'button', onclick: function () { $('q').value = p[0]; setUrlQuery(p[0]); showPlace(p, p[0], []); } },
              p[0] + ', ' + p[2] + ' County');
          })));
      }
      track('search/not-found/city', 'City or community not found');
      return message('Not found', 'No city or community named “' + q + '” is in this map. Try a ZIP code or a full street address, such as 1950 Parkside Dr, Concord, CA.');
    });
  }
  function showPlace(p, q, others) {
    var kind = p[1] === 'cdp' ? 'Community (unincorporated)' : (p[1] === 'town' ? 'Town' : 'City');
    track('search/city/' + slug(p[2]) + '/' + slug(p[0]), 'City search · ' + p[0] + ', ' + p[2] + ' County');
    showList({ kind: kind + ' · ' + p[2] + ' County', title: p[0], query: q || p[0], items: p[6], bbox: p[5], unit: 'of area', unitLong: 'place',
      note: 'Census tracts that overlap ' + p[0] + '.' + (others && others.length ? ' Also named ' + p[0] + ': ' + others.map(function (x) { return x[2] + ' County'; }).join(', ') + '.' : '') });
  }
  function searchPoint(ll, q, o) {
    o = o || {};
    busy('Finding the census tract…');
    placePin(ll);
    var cs = countiesIn(ll[0], ll[1], ll[0], ll[1]);
    return Promise.all(cs.map(ensureCounty)).then(function () {
      var hit = null;
      tractById.forEach(function (t) {
        if (!hit && t.bbox[0] <= ll[0] && t.bbox[2] >= ll[0] && t.bbox[1] <= ll[1] && t.bbox[3] >= ll[1] && contains(t.geom, ll[0], ll[1])) hit = t;
      });
      if (!hit) {
        flyTo(ll, 12);
        track('search/no-tract', 'Point outside the map or on water');
        return message('No tract here', 'That point is outside the map’s counties or on water.');
      }
      return showTract(hit.id, { address: o.label || (ll[1].toFixed(5) + ', ' + ll[0].toFixed(5)), addressNote: o.note || 'Coordinates you entered',
        point: ll, radius: true, query: q, ev: o.ev });
    });
  }
  function fallbackToPoint(q, hint) {
    return searchPoint(hint.ll, q, { label: hint.label, ev: hint.approx ? 'search/approx' : 'search/osm-fallback', note: hint.approx
      ? 'Approximate: the Census Bureau could not match this house number, so the map used the street location from OpenStreetMap.'
      : 'Located with OpenStreetMap data because the Census Bureau geocoder returned no match. Confirm in the FFIEC geocoder.' });
  }
  function searchAddress(q, hint) {
    busy('Looking up the address…');
    return geocode(q).then(function (data) {
      var m = (data && data.result && data.result.addressMatches) || [];
      if (!m.length) {
        if (hint && hint.ll) return fallbackToPoint(q, hint);
        track('search/not-found/address', 'Address not matched by the Census geocoder');
        return message('Address not found', 'The U.S. Census Bureau could not match “' + q + '”. Add the city and ZIP code, check the spelling, or search by ZIP code.');
      }
      var a = m[0], ll = [a.coordinates.x, a.coordinates.y];
      var tr = ((a.geographies || {})['Census Tracts'] || [])[0];
      var gid = tr && tr.GEOID;
      placePin(ll);
      if (!gid || gid.slice(0, 2) !== '06' || !META.counties[gid.slice(2, 5)]) {
        flyTo(ll, 11);
        track('search/outside/address', 'Address outside the map');
        return message('Outside coverage', a.matchedAddress + ' is outside this map, which covers 48 counties of Northern and Central California.');
      }
      return showTract(gid, { address: a.matchedAddress, point: ll, radius: true, query: q, ev: 'search/address' });
    }, function () {
      track('error/census-geocoder', 'Census geocoder did not answer', true);
      if (hint && hint.ll) return fallbackToPoint(q, hint);
      message('Address service unavailable', 'The U.S. Census Bureau address service did not answer. Please try again in a moment, or search by ZIP code.');
    });
  }

  /* ------------------------------------------------------------ address picker (type-ahead) */
  var SUG = { items: [], index: -1, timer: null, ctl: null, seq: 0, cache: new Map(), noLayer: false };
  var SUG_ICON = {
    addr: '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M12 2C7.6 2 4 5.5 4 9.9 4 15.8 12 22 12 22s8-6.2 8-12.1C20 5.5 16.4 2 12 2Z" fill="#dc2626"/><circle cx="12" cy="9.8" r="3" fill="#fff"/></svg>',
    street: '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M8.5 3 5 21M15.5 3 19 21" stroke="#6b7280" stroke-width="2" fill="none" stroke-linecap="round"/><path d="M12 4v3M12 10.5v3M12 17v3" stroke="#6b7280" stroke-width="2" stroke-linecap="round"/></svg>',
    place: '<svg viewBox="0 0 24 24" width="20" height="20"><path d="M3 21h18M5 21V10l5-3v14M10 21V4l9 4v13" stroke="#16a34a" stroke-width="2" fill="none" stroke-linejoin="round"/></svg>',
    zip: '<svg viewBox="0 0 24 24" width="20" height="20"><rect x="3" y="6" width="18" height="12" rx="2" stroke="#7c3aed" stroke-width="2" fill="none"/><path d="M7 10h4M7 14h7" stroke="#7c3aed" stroke-width="2" stroke-linecap="round"/></svg>'
  };
  function hideSug() {
    var b = $('sug');
    if (!b) return;
    b.hidden = true; SUG.index = -1;
    $('q').setAttribute('aria-expanded', 'false');
    $('q').removeAttribute('aria-activedescendant');
  }
  function renderSug(items, loading) {
    var b = $('sug');
    SUG.items = items; SUG.index = -1;
    b.replaceChildren();
    items.forEach(function (it, i) {
      var li = h('li', { id: 'sug-' + i, role: 'option', class: 'sug-item', 'aria-selected': 'false' },
        h('span', { class: 'sug-ic', svg: SUG_ICON[it.kind] }),
        h('span', { class: 'sug-tx' }, h('b', { text: it.label }), it.sub ? h('small', { text: it.sub }) : null));
      li.addEventListener('mousedown', function (e) { e.preventDefault(); });
      li.addEventListener('click', function () { pickSug(it); });
      b.appendChild(li);
    });
    if (loading) b.appendChild(h('li', { class: 'sug-note', role: 'presentation' }, h('span', { class: 'spin sm', 'aria-hidden': 'true' }), 'Looking up addresses…'));
    else if (!items.length) b.appendChild(h('li', { class: 'sug-note', role: 'presentation', text: 'No suggestions. Press Search to look up what you typed.' }));
    if (items.some(function (it) { return it.kind === 'addr' || it.kind === 'street'; })) {
      b.appendChild(h('li', { class: 'sug-foot', role: 'presentation', text: 'Address suggestions: Photon by Komoot · © OpenStreetMap contributors' }));
    }
    b.hidden = false;
    $('q').setAttribute('aria-expanded', 'true');
  }
  function moveSug(d) {
    var n = SUG.items.length, b = $('sug');
    if (!n || b.hidden) return;
    var i = SUG.index + d;
    if (i >= n) i = -1; else if (i < -1) i = n - 1;
    SUG.index = i;
    Array.prototype.forEach.call(b.querySelectorAll('.sug-item'), function (li, k) { li.setAttribute('aria-selected', String(k === i)); });
    if (i >= 0) {
      $('q').setAttribute('aria-activedescendant', 'sug-' + i);
      var el = $('sug-' + i); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
    } else $('q').removeAttribute('aria-activedescendant');
  }
  function localSug(v) {
    var out = [];
    if (/^\d{3,5}$/.test(v) && ZIPS) {
      Object.keys(ZIPS).filter(function (z) { return z.indexOf(v) === 0; }).sort().slice(0, 6).forEach(function (z) {
        var t = ZIPS[z].t[0], c = t && META && META.counties[t[0].slice(2, 5)];
        out.push({ kind: 'zip', label: 'ZIP ' + z, sub: 'ZIP code area' + (c ? ' · ' + c.name + ' County' : ''), zip: z });
      });
    } else if (!/\d/.test(v) && PLACES) {
      var n = normName(v);
      if (n.length < 2) return out;
      var starts = function (p) { var m = normName(p[0]); return m.indexOf(n) === 0 ? 0 : (m.indexOf(' ' + n) > 0 ? 1 : 2); };
      PLACES.filter(function (p) { return starts(p) < 2; })
        .sort(function (a, b) { return starts(a) - starts(b) || rankPlace(a, b); })
        .slice(0, 3).forEach(function (p) {
          out.push({ kind: 'place', label: p[0], sub: (p[1] === 'cdp' ? 'Community' : (p[1] === 'town' ? 'Town' : 'City')) + ' · ' + p[2] + ' County', place: p });
        });
    }
    return out;
  }
  function parsePhoton(d) {
    var out = [], seen = {};
    ((d && d.features) || []).forEach(function (f) {
      var p = f.properties || {};
      if (p.countrycode && String(p.countrycode).toUpperCase() !== 'US') return;
      if (p.state && p.state !== 'California') return;
      var type = p.type || '';
      var street = p.street || (type === 'street' ? p.name : null);
      if (!street || !f.geometry || !f.geometry.coordinates) return;
      if (SUG.noLayer && !(p.housenumber || type === 'street')) return;
      var num = p.housenumber || '';
      var city = p.city || p.town || p.village || p.locality || p.district || p.county || '';
      var zip = p.postcode || '';
      var label = (num ? num + ' ' : '') + street;
      var sub = [city, ('CA ' + zip).trim()].filter(Boolean).join(', ');
      var k = (label + '|' + city + '|' + zip).toLowerCase();
      if (seen[k]) return;
      seen[k] = 1;
      out.push({ kind: num ? 'addr' : 'street', label: label, sub: sub, num: num, street: street, ll: f.geometry.coordinates.slice(0, 2) });
    });
    return out.slice(0, 6);
  }
  function photon(v) {
    var key = v.toLowerCase();
    if (SUG.cache.has(key)) return Promise.resolve(SUG.cache.get(key));
    if (SUG.ctl) SUG.ctl.abort();
    var ctl = window.AbortController ? new AbortController() : null;
    SUG.ctl = ctl;
    var c = map ? map.getCenter() : { lng: -121.6, lat: 38.4 };
    var url = CFG.suggestUrl + '?q=' + encodeURIComponent(v) + '&limit=12&lang=en&bbox=' + CFG.suggestBbox +
      '&lat=' + c.lat.toFixed(1) + '&lon=' + c.lng.toFixed(1) + (SUG.noLayer ? '' : '&layer=house&layer=street');   /* map area, rounded to about 10 km */
    return fetch(url, ctl ? { signal: ctl.signal } : {}).then(function (r) {
      if (!r.ok) {
        if (r.status === 400 && !SUG.noLayer) { SUG.noLayer = true; return photon(v); }
        throw new Error('suggestions ' + r.status);
      }
      return r.json().then(function (d) {
        var res = parsePhoton(d);
        if (SUG.cache.size > 80) SUG.cache.clear();
        SUG.cache.set(key, res);
        return res;
      });
    });
  }
  function suggest(v) {
    var seq = ++SUG.seq;
    Promise.all([loadZips().catch(function () {}), loadPlaces().catch(function () {})]).then(function () {
      if (seq !== SUG.seq || document.activeElement !== $('q')) return;
      var local = localSug(v);
      if (/^\d{1,5}$/.test(v)) {               /* digits only: ZIP codes (or a house number still being typed) */
        if (local.length) renderSug(local, false); else hideSug();
        return;
      }
      renderSug(local, true);
      photon(v).then(function (remote) {
        if (seq !== SUG.seq || document.activeElement !== $('q')) return;
        renderSug(local.concat(remote), false);
      }, function (e) {
        if (seq !== SUG.seq || (e && e.name === 'AbortError')) return;
        track('error/suggestions', 'Address suggestions did not load', true);
        if (local.length) renderSug(local, false); else hideSug();
      });
    });
  }
  function pickSug(it) {
    hideSug();
    if (it.kind === 'zip') return search(it.zip, null, 'picked-zip');
    if (it.kind === 'place') return search(it.place[0], { place: it.place }, 'picked-city');
    var tail = it.sub ? ', ' + it.sub : '';
    var typedNum = ($('q').value.match(/^\s*(\d+[A-Za-z]?)\s+\S/) || [])[1];
    if (it.kind === 'addr') return search(it.label + tail, { ll: it.ll, label: it.label + tail }, 'picked-address');
    if (typedNum) return search(typedNum + ' ' + it.street + tail, { ll: it.ll, label: it.street + tail, approx: true }, 'picked-street');
    return search(it.label + tail, { ll: it.ll, label: it.label + tail, street: true }, 'picked-street');
  }
  function setupSuggest() {
    var input = $('q');
    input.addEventListener('input', function () {
      var v = input.value.trim().replace(/\s+/g, ' ');
      clearTimeout(SUG.timer);
      if (v.length < 3) { SUG.seq++; hideSug(); return; }
      SUG.timer = setTimeout(function () { suggest(v); }, 220);
    });
    input.addEventListener('keydown', function (e) {
      if ($('sug').hidden) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); moveSug(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); moveSug(-1); }
      else if (e.key === 'Escape') { e.preventDefault(); hideSug(); }
      else if (e.key === 'Enter' && SUG.index >= 0) { e.preventDefault(); pickSug(SUG.items[SUG.index]); }
    });
    input.addEventListener('blur', function () { setTimeout(hideSug, 200); });
    input.addEventListener('focus', function () {
      if (input.value.trim().length >= 3 && SUG.items.length) renderSug(SUG.items, false);
    });
  }

  /* ------------------------------------------------------------ legend and UI */
  function buildLegend() {
    var body = $('lg-body');
    ORDER.forEach(function (b) {
      var B = BANDS[b];
      var row = h('button', { class: 'lg-row', type: 'button', 'aria-pressed': 'true' },
        h('span', { class: 'sw', style: '--c:' + B.color }),
        h('span', { class: 'lg-tx' }, h('b', { text: B.label }), h('small', { text: B.short })));
      row.addEventListener('click', function () {
        visible[b] = !visible[b];
        row.classList.toggle('off', !visible[b]);
        row.setAttribute('aria-pressed', String(visible[b]));
        applyFilters();
        track('tool/legend-filter', 'Legend color hidden or shown');
      });
      body.appendChild(row);
    });
    var hrow = h('button', { id: 'lg-homes', class: 'lg-row lg-homes', type: 'button', 'aria-pressed': 'true', hidden: true },
      h('span', { class: 'sw-home', svg: HOME_SVG }),
      h('span', { class: 'lg-tx' }, h('b', { text: 'Homes for sale' }), h('small', { id: 'lg-homes-sub', text: '' })));
    hrow.addEventListener('click', function () {
      setHomesOn(!HOMES.on);
      track('tool/homes-toggle', 'Homes for sale shown or hidden');
    });
    body.appendChild(hrow);
    body.appendChild(h('div', { id: 'lg-new', class: 'lg-row lg-new', hidden: true },
      h('span', { class: 'nbadge', text: 'NEW' }),
      h('span', { class: 'lg-tx' }, h('b', { text: 'New listings' }), h('small', { id: 'lg-new-sub', text: '' }))));
    $('lg-head').addEventListener('click', function () {
      var closed = $('legend').classList.toggle('closed');
      $('lg-head').setAttribute('aria-expanded', String(!closed));
    });
  }
  function welcome() {
    openPanel(h('div', { class: 'msg' },
      h('h3', { text: 'Find NACA areas' }),
      h('p', { text: 'Start typing a ZIP code, a city or a street address and pick it from the list. Green tracts are NACA Priority Areas, blue are Eligible Areas.' }),
      h('p', { text: 'Around Concord and Clayton, tap Homes at the top to list and filter homes for sale.' }),
      h('div', { class: 'examples' }, ['95814', 'Walnut Creek', '1950 Parkside Dr, Concord, CA'].map(function (x) {
        return h('button', { type: 'button', onclick: function () { search(x, null, 'example'); } }, x);
      }))));
  }
  function webglOK() {
    try { var c = document.createElement('canvas'); return !!(c.getContext('webgl2') || c.getContext('webgl')); } catch (e) { return false; }
  }
  function setTopH() {
    document.documentElement.style.setProperty('--topH', $('top').offsetHeight + 'px');
  }

  function start() {
    var counting = new URLSearchParams(location.search).get('counting');   /* ?counting=off: the owner's Home Screen shortcut */
    try { if (counting === 'off') localStorage.setItem('skipgc', 't'); else if (counting === 'on') localStorage.removeItem('skipgc'); } catch (e) { /* storage blocked */ }
    var tog = gcToggle();
    if (!tog) gcPageview();
    var sp0 = new URLSearchParams(location.search);
    URLX.counting = counting === 'off' || counting === 'on' ? counting : '';
    CUR_Q = sp0.get('q') || '';
    loadPrefs();
    var linkF = filterFromUrl(sp0), linkC = linkF ? centerFromUrl(sp0.get('c')) : null;
    if (linkF && (activeKeys(linkF).length || linkC)) {
      var lk = linkKey(linkF, linkC);
      LINK = { key: lk, f: linkF, c: linkC, decided: decidedLinks().indexOf(lk) >= 0, note: false };
      if (LINK.decided) {                       /* kept or turned down here before: this device's own filters win */
        LINKURL = { f: linkF, c: linkC };      /* the link stays in the address, so a new Home Screen icon still gets it */
        LINK.note = (!sameFilter(FS, linkF) || !!(linkC && (!CTR || miles(CTR.ll, linkC) > 0.1))) && decidedLinks().indexOf('n:' + lk) < 0;   /* said once per link */
      } else {                                  /* for this visit only, until the visitor keeps them */
        FS = normFilter(linkF); FROM_LINK = true; LINKURL = 'live';
        if (linkC) CTR = { ll: linkC, label: 'Center from a shared link', src: 'link', at: '' };
      }
      track('search/opened-filter-link', 'Opened a link with home filters');
    }
    showVisits();
    buildLegend();
    setTopH();
    window.addEventListener('resize', setTopH);
    if (window.innerWidth < 700) { $('legend').classList.add('closed'); $('lg-head').setAttribute('aria-expanded', 'false'); }
    $('search').addEventListener('submit', function (e) { e.preventDefault(); search($('q').value, null, 'typed'); });
    setupSuggest();
    $('panel-x').addEventListener('click', closePanel);
    $('homes-btn').addEventListener('click', function () { showHomesList(); });
    $('filters-btn').addEventListener('click', function () { track('homes/filters-top', 'Filters button in the top bar'); showFilterEditor(); });
    $('about-btn').addEventListener('click', function () {
      var d = $('about');
      if (d.showModal) d.showModal(); else d.setAttribute('open', '');
      track('tool/about', 'About page opened');
    });
    $('about').addEventListener('click', function (e) {     /* a tap on the dimmed area around the box closes it */
      if (e.target === this && this.close) this.close();
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !$('panel').hidden && !$('about').open) closePanel(); });
    document.addEventListener('click', function (e) {
      var a = e.target && e.target.closest ? e.target.closest('a[href^="http"]') : null;
      if (!a || a.host === location.host) return;
      var site = a.hostname.replace(/^www\./, '');
      track('out/' + site, 'Link opened: ' + site);
    }, true);

    var toggled = function (t) {
      message(t === 'off' ? 'Visit counting is off' : 'Visit counting is on', t === 'off'
        ? 'Visits from this browser are no longer counted. Open the same link again to count them again.'
        : 'Visits from this browser are counted again.');
    };
    window.addEventListener('hashchange', function () { var t = gcToggle(); if (t) toggled(t); });   /* link opened on an open page */

    var q0 = new URLSearchParams(location.search).get('q');
    if (tog) toggled(tog);
    else if (q0) { $('q').value = q0; busy('Loading the map…'); } else if (linkF) busy('Loading homes for sale…'); else welcome();

    if (!window.maplibregl || !webglOK()) {
      track('error/no-webgl', 'Browser cannot draw the map', true);
      message('Map cannot start', 'This browser cannot draw the map (WebGL is off or unavailable). Please open the page in Safari, Chrome or Edge.');
      return;
    }
    Promise.all([loadStyle(), fetchJSON('data/meta.json'), fetchJSON('data/overview.json')]).then(function (res) {
      META = res[1];
      buildOverview(res[2]);
      map = new maplibregl.Map({
        container: 'map', style: res[0], bounds: CFG.coverage, fitBoundsOptions: { padding: pads() },
        maxBounds: CFG.maxBounds, minZoom: 4.5, maxZoom: 18.5, dragRotate: false, pitchWithRotate: false, touchPitch: false,
        attributionControl: false, renderWorldCopies: false, fadeDuration: 150
      });
      window.__map = map;
      map.touchZoomRotate.disableRotation();
      map.keyboard.disableRotation();
      map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
      map.addControl(new maplibregl.AttributionControl({ compact: true,
        customAttribution: 'U.S. Census Bureau · FFIEC ' + (META.ffiec_year || 2026) }), 'bottom-right');
      map.addControl(new maplibregl.ScaleControl({ unit: 'imperial', maxWidth: 100 }), 'bottom-right');
      map.on('error', function (e) { if (window.console) console.warn('map:', e && e.error ? e.error.message : e); });
      map.on('load', function () {
        addLayers();
        loadBorders();
        map.on('moveend', loadVisible);
        map.on('moveend', function () { if (map.getZoom() >= CFG.homesZoom - 1) loadHomes(); });
        loadVisible();
        setTimeout(loadHomes, 2500);                           /* small file; shows the legend row once listings exist */
        map.on('click', function (e) {
          if (PICK) {                                            /* "Tap the map" to set the home-search center */
            PICK = false;
            setCenter({ ll: [e.lngLat.lng, e.lngLat.lat], label: 'Point picked on the map', src: 'map' }, true);
            track('center/map', 'Home-search center picked on the map');
            renderFilterEditor();
            return;
          }
          var hi = homeAt(e.point);
          if (hi >= 0) { var mvh = mainView; tapHome(hi, mvh ? { label: mvh.label, fn: mvh.show } : null); return; }
          var fs = map.queryRenderedFeatures(e.point, { layers: ['tract-fill', 'over-fill'] });
          if (!fs.length) return;
          fs.sort(function (a, b) { return (a.layer.id === 'tract-fill' ? 0 : 1) - (b.layer.id === 'tract-fill' ? 0 : 1); });
          var ll = [e.lngLat.lng, e.lngLat.lat];
          var mv = mainView;
          showTract(fs[0].properties.id, { click: ll, eyebrow: 'Selected on the map', ev: 'tap', back: mv ? { label: mv.label, fn: mv.show } : null });
        });
        map.on('mouseenter', 'tract-fill', function () { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'tract-fill', function () { map.getCanvas().style.cursor = ''; });
        map.on('mouseenter', 'over-fill', function () { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'over-fill', function () { map.getCanvas().style.cursor = ''; });
        window.__ready = true;
        resolveReady();
        if (q0 && !tog) search(q0, null, 'link');
        else if (linkF && !tog) showHomesList({ quiet: true });
      });
    }).catch(function (e) {
      if (window.console) console.error(e);
      track('error/map-data', 'Map data did not load', true);
      message('Map data did not load', 'Please check the connection and reload the page.');
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

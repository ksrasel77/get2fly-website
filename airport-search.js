/* Get2Fly airport search for the existing "Select Departure / Select Destination" popup (#airport-drawer).
   - Reads /airports.json (iata, name, city, country code) once, then searches it in the browser.
   - Search by city, airport name, country or 3-letter IATA code. Accent-insensitive ("zurich" finds Zürich).
   - Picking a result calls the page's own window.selectAirport(), so there is only ONE popup and ONE place that stores the choice.
   - This file does not create any extra dropdown and does not touch the route boxes. */
(function () {
  'use strict';
  var AIRPORTS_URL = '/airports.json', MAX_RESULTS = 30;

  // Big hubs rank first when several airports match equally.
  var HUBS = new Set(('BAH DMM DXB AUH SHJ DOH KWI MCT RUH JED MED DAC CGP ZYL CXB BOM DEL MAA BLR HYD CCU COK KHI LHE ISB CMB KTM KUL SIN BKK DMK HKG ICN NRT HND KIX PEK PKX PVG CAN MNL CGK DPS SGN HAN SYD MEL AKL ' +
    'LHR LGW STN LTN MAN CDG ORY AMS FRA MUC BER IST SAW MAD BCN LIS FCO MXP ZRH GVA VIE CPH ARN OSL HEL DUB ATH BRU WAW PRG BUD SVO DME JFK EWR LGA LAX ORD ATL DFW MIA SFO SEA BOS IAD DCA YYZ YVR YUL MEX GRU GIG EZE BOG LIM SCL ' +
    'CAI JNB CPT NBO ADD LOS ACC CMN TUN ALG AMM BEY TLV BGW THR IKA MHD').split(' '));
  // Common alternative names and city groups, shown first.
  var ALIASES = { 'new york': 'JFK EWR LGA', nyc: 'JFK EWR LGA', london: 'LHR LGW STN LTN LCY', lon: 'LHR LGW STN LTN LCY', paris: 'CDG ORY', tokyo: 'HND NRT', washington: 'IAD DCA', moscow: 'SVO DME VKO', milan: 'MXP LIN BGY',
    rome: 'FCO CIA', chicago: 'ORD MDW', istanbul: 'IST SAW', bangkok: 'BKK DMK', seoul: 'ICN GMP', beijing: 'PEK PKX', shanghai: 'PVG SHA', 'sao paulo': 'GRU CGH VCP', 'buenos aires': 'EZE AEP', osaka: 'KIX ITM',
    bombay: 'BOM', calcutta: 'CCU', madras: 'MAA', dacca: 'DAC', peking: 'PEK', saigon: 'SGN', 'ho chi minh': 'SGN', 'cox s bazar': 'CXB', coxs: 'CXB', chattogram: 'CGP', sylhet: 'ZYL', 'abu dhabi': 'AUH', 'kuala lumpur': 'KUL',
    bangladesh: 'DAC CGP CXB ZYL', bahrain: 'BAH', qatar: 'DOH', 'saudi arabia': 'RUH JED DMM MED', 'united arab emirates': 'DXB AUH SHJ', uae: 'DXB AUH SHJ', kuwait: 'KWI', oman: 'MCT', india: 'DEL BOM BLR MAA HYD CCU', pakistan: 'KHI LHE ISB', nepal: 'KTM', 'sri lanka': 'CMB', malaysia: 'KUL',
    thailand: 'BKK DMK HKT', 'united kingdom': 'LHR LGW MAN', uk: 'LHR LGW MAN', 'united states': 'JFK LAX ORD', usa: 'JFK LAX ORD', canada: 'YYZ YVR YUL', australia: 'SYD MEL', egypt: 'CAI', turkey: 'IST SAW', philippines: 'MNL', indonesia: 'CGK DPS' };
  var MINOR = /(air force|air base|army|naval|heliport|helipad|seaplane|airstrip|airfield|\bstation\b|\braf\b)/i;

  var airports = null, byIata = {}, loading = null, failed = false, regionNames = null;
  try { regionNames = new Intl.DisplayNames(['en'], { type: 'region' }); } catch (e) { regionNames = null; }

  var norm = function (s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); };
  var cleanCity = function (a) { return (a.city || '').replace(/\s+Airport$/i, '').trim() || a.iata; };
  var fullName = function (a) { return a.name.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/^[^/]+\/\s*/, '').trim() || a.name; };               // drops "(formerly ...)" and a leading "City / "
  var shortName = function (a) { return fullName(a).replace(/\bInternational\b/g, 'Intl.'); };                                                 // short form for the narrow route box
  var countryName = function (code) { try { return (regionNames && regionNames.of(code)) || code; } catch (e) { return code; } };
  var wordStart = function (hay, t) { return (' ' + hay).indexOf(' ' + t) !== -1; };

  function load() {
    if (airports) return Promise.resolve(airports);
    if (!loading) {
      loading = fetch(AIRPORTS_URL).then(function (r) { if (!r.ok) throw new Error('airports.json ' + r.status); return r.json(); }).then(function (list) {
        airports = (Array.isArray(list) ? list : []).filter(function (a) { return a && typeof a.iata === 'string' && /^[A-Za-z]{3}$/.test(a.iata.trim()) && a.name; }).map(function (a) {
          var o = { iata: a.iata.trim().toUpperCase(), name: String(a.name).trim(), city: String(a.city || '').trim(), country: String(a.country || '').trim() };
          o.cn = countryName(o.country); o.k = { i: o.iata.toLowerCase(), c: norm(cleanCity(o)), n: norm(fullName(o)), k: norm(o.cn) };
          o.bonus = (HUBS.has(o.iata) ? 200 : 0) + (/International/.test(o.name) ? 60 : 0) - (MINOR.test(o.name) ? 150 : 0);
          byIata[o.iata] = o; return o;
        });
        failed = false; return airports;
      }).catch(function (e) { console.error(e); failed = true; loading = null; return null; });
    }
    return loading;
  }

  // Score one airport for one search word (0 = no match).
  function tokenScore(a, t) {
    var k = a.k, s = 0, set = function (v) { if (v > s) s = v; };
    if (k.i === t) set(1000); else if (t.length >= 2 && k.i.indexOf(t) === 0) set(600);
    if (k.c === t) set(900); else if (k.c.indexOf(t) === 0) set(800); else if (wordStart(k.c, t)) set(650); else if (t.length >= 3 && k.c.indexOf(t) !== -1) set(350);
    if (k.n.indexOf(t) === 0) set(500); else if (wordStart(k.n, t)) set(450); else if (t.length >= 3 && k.n.indexOf(t) !== -1) set(250);
    if (k.k === t) set(220); else if (k.k.indexOf(t) === 0) set(200); else if (wordStart(k.k, t)) set(150);
    return s;
  }
  function search(query) {
    var q = norm(query); if (!q) return [];
    var tokens = q.split(' '), first = (ALIASES[q] || '').split(' ').filter(Boolean), out = [], seen = {};
    for (var i = 0; i < airports.length; i++) {
      var a = airports[i], total = 0, ok = true;
      for (var j = 0; j < tokens.length; j++) { var sc = tokenScore(a, tokens[j]); if (!sc) { ok = false; break; } total += sc; }
      if (!ok) continue;
      var score = total / tokens.length + a.bonus;
      if (tokens.length > 1 && (a.k.c + ' ' + a.k.n).indexOf(q) !== -1) score += 100;
      var pos = first.indexOf(a.iata); if (pos !== -1) score += 100000 - pos * 10000;        // alias airports go first, in the listed order
      out.push({ a: a, s: score }); seen[a.iata] = true;
    }
    first.forEach(function (code, pos) { var a = byIata[code]; if (a && !seen[code]) out.push({ a: a, s: 100000 - pos * 10000 + a.bonus }); });   // old names like Bombay or Calcutta appear nowhere in the data, so add their airports directly
    out.sort(function (x, y) { return y.s - x.s || x.a.name.length - y.a.name.length; });
    return out.slice(0, MAX_RESULTS).map(function (x) { return x.a; });
  }

  // ---------------- connect to the existing popup
  function init() {
    var input = document.getElementById('drawer-search-input'), drawer = document.getElementById('airport-drawer'), defaults = document.getElementById('airport-default'),
        box = document.getElementById('airport-results'), list = document.getElementById('airport-results-list'), title = document.getElementById('airport-results-title');
    if (!input || !drawer || !defaults || !box || !list) return;                                                       // popup not on this page: do nothing
    var shown = [], active = -1, seq = 0;
    input.setAttribute('role', 'combobox'); input.setAttribute('aria-autocomplete', 'list'); input.setAttribute('aria-controls', 'airport-results-list'); input.setAttribute('inputmode', 'search'); input.setAttribute('enterkeyhint', 'search'); input.setAttribute('autocapitalize', 'off'); input.setAttribute('spellcheck', 'false');
    input.placeholder = 'Type city, airport or code (e.g. Dhaka, JFK, DXB)...';

    function showDefaults() { shown = []; active = -1; list.textContent = ''; box.hidden = true; defaults.hidden = false; }
    function message(text) { list.textContent = ''; var d = document.createElement('div'); d.className = 'ap-msg'; d.textContent = text; list.appendChild(d); }
    function pick(a) { if (typeof window.selectAirport !== 'function') return; window.selectAirport(cleanCity(a), a.iata, shortName(a)); input.value = ''; showDefaults(); }   // the page's own function stores the choice and closes the popup
    function mark(i) { var items = list.querySelectorAll('.airport-list-item'); items.forEach(function (el, n) { el.classList.toggle('active', n === i); el.setAttribute('aria-selected', n === i ? 'true' : 'false'); }); active = i; if (items[i]) items[i].scrollIntoView({ block: 'nearest' }); }
    function render(res, q) {
      shown = res; active = -1; list.textContent = ''; defaults.hidden = true; box.hidden = false;
      title.textContent = res.length ? 'Airports matching “' + q.trim() + '”' : 'No airports found';
      if (!res.length) return message('No airport matches “' + q.trim() + '”. Try the city name or the 3-letter code.');
      res.forEach(function (a) {
        var row = document.createElement('div'); row.className = 'airport-list-item'; row.setAttribute('role', 'option');
        var info = document.createElement('div'); info.className = 'airport-info';
        var h = document.createElement('h5'), ic = document.createElement('i'); ic.className = 'fa-solid fa-plane'; h.appendChild(ic); h.appendChild(document.createTextNode(' ' + cleanCity(a) + ', ' + a.cn));
        var p = document.createElement('p'); p.textContent = fullName(a);
        var b = document.createElement('span'); b.className = 'iata-badge'; b.textContent = a.iata;
        info.appendChild(h); info.appendChild(p); row.appendChild(info); row.appendChild(b);
        row.addEventListener('click', function () { pick(a); });
        list.appendChild(row);
      });
    }
    function refresh() {
      var q = input.value, mine = ++seq;
      if (!norm(q)) return showDefaults();
      if (!airports) { defaults.hidden = true; box.hidden = false; title.textContent = 'Searching…'; message(failed ? 'The airport list could not be loaded. Please check your connection.' : 'Loading airports…'); }
      load().then(function (data) {
        if (mine !== seq) return;                                                                                   // a newer keystroke already replaced this one
        if (!data) { defaults.hidden = true; box.hidden = false; title.textContent = 'Airports unavailable'; return message('The airport list could not be loaded. You can still pick one of the popular airports.'); }
        render(search(q), q);
      });
    }
    input.addEventListener('input', refresh);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { var c = document.getElementById('close-drawer'); if (c) c.click(); return; }
      if (box.hidden || !shown.length) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); mark(Math.min(active + 1, shown.length - 1)); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); mark(Math.max(active - 1, 0)); }
      else if (e.key === 'Enter') { e.preventDefault(); pick(shown[active >= 0 ? active : 0]); }
    });
    // Each time the popup is opened, start fresh (the page's own handlers open it and focus the box).
    ['origin-box', 'dest-box'].forEach(function (id) { var el = document.getElementById(id); if (el) el.addEventListener('click', function () { input.value = ''; showDefaults(); load(); }); });
    var swap = document.getElementById('swap-route-btn'); if (swap) swap.addEventListener('click', function () { input.value = ''; showDefaults(); });
    // Download the list quietly once the page is idle so the first search is instant.
    (window.requestIdleCallback || function (f) { setTimeout(f, 1500); })(function () { load(); });
  }
  // The page sets up its own popup when it finishes loading, so wait for that (our listener is registered later, so it runs after).
  if (document.readyState === 'complete') init(); else document.addEventListener('DOMContentLoaded', init);
  window.__airportSearch = { search: function (q) { return airports ? search(q) : []; }, load: load };               // handy for testing in the browser console
})();

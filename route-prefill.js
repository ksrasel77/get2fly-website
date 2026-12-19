/* Route landing pages link to /?from=BAH&to=DAC (optional &fc=Manama&tc=Dhaka for the city names shown).
   This file only fills in the existing search form using the page's own window.selectAirport(); it never searches, prices or books. */
(function () {
  'use strict';
  var q = new URLSearchParams(location.search);
  // /?screen=manage opens the existing "Manage Booking" panel (used by the Manage Booking button on route pages)
  if (q.get('screen') === 'manage') {
    window.addEventListener('load', function () {
      var m = document.querySelector('[data-screen="manage"]');
      if (m) m.click();
      try { history.replaceState({}, '', location.pathname + location.hash); } catch (e) {}
    });
    return;
  }
  var from = (q.get('from') || '').toUpperCase(), to = (q.get('to') || '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to) || from === to) return;
  var cityOf = { from: (q.get('fc') || '').slice(0, 40), to: (q.get('tc') || '').slice(0, 40) };

  function ready(fn) { if (document.readyState === 'complete') fn(); else window.addEventListener('load', fn); }
  var short = function (n) { return String(n || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\bInternational\b/g, 'Intl.').trim(); };

  ready(function () {
    if (typeof window.selectAirport !== 'function') return;
    fetch('/airports.json').then(function (r) { return r.json(); }).then(function (list) {
      var by = {}; list.forEach(function (a) { if (!by[a.iata]) by[a.iata] = a; });
      var o = by[from], d = by[to]; if (!o || !d) return;
      var ob = document.getElementById('origin-box'), db = document.getElementById('dest-box');
      if (!ob || !db) return;
      ob.click(); window.selectAirport(cityOf.from || (o.city || from).replace(/\s*\(.*$/, ''), from, short(o.name));
      db.click(); window.selectAirport(cityOf.to || (d.city || to).replace(/\s*\(.*$/, ''), to, short(d.name));
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      try { history.replaceState({}, '', location.pathname + location.hash); } catch (e) {}
    }).catch(function () {});
  });
})();

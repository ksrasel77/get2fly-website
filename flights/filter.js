/* Client-side filter tabs for /flights/ (no reload). Without JavaScript every route stays visible. */
(function () {
  var tabs = document.querySelectorAll('.tab'), groups = document.querySelectorAll('.route-group');
  if (!tabs.length) return;
  function apply(f) {
    tabs.forEach(function (t) { var on = t.getAttribute('data-filter') === f; t.classList.toggle('on', on); t.setAttribute('aria-selected', on ? 'true' : 'false'); });
    groups.forEach(function (g) {
      var show = f === 'all' || g.getAttribute('data-group') === f;
      if (show) { g.hidden = false; requestAnimationFrame(function () { g.classList.remove('is-out'); }); }
      else { g.classList.add('is-out'); setTimeout(function () { if (g.classList.contains('is-out')) g.hidden = true; }, 220); }
    });
  }
  tabs.forEach(function (t) { t.addEventListener('click', function () { apply(t.getAttribute('data-filter')); }); });
})();

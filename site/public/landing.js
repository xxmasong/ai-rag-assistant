(function () {
  var header = document.querySelector('[data-header]');
  var onScroll = function () { header.classList.toggle('is-scrolled', scrollY > 8); };
  onScroll(); addEventListener('scroll', onScroll, { passive: true });

  var button = document.querySelector('[data-menu]'), sheet = document.getElementById('menu-sheet');
  var setMenu = function (open) { button.setAttribute('aria-expanded', String(open)); sheet.hidden = !open; };
  button.addEventListener('click', function () { setMenu(sheet.hidden); });
  sheet.addEventListener('click', function (e) { if (e.target.closest('a')) setMenu(false); });
  addEventListener('keydown', function (e) { if (e.key === 'Escape' && !sheet.hidden) { setMenu(false); button.focus(); } });

  var sections = document.querySelectorAll('[data-reveal]');
  if (!('IntersectionObserver' in window)) { sections.forEach(function (s) { s.classList.add('is-in'); }); return; }
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('is-in'); io.unobserve(e.target); } });
  }, { rootMargin: '0px 0px -12% 0px' });
  sections.forEach(function (s) { io.observe(s); });

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});
})();

(function () {
  var key = 'site-theme', root = document.documentElement;
  var saved = null; try { saved = localStorage.getItem(key); } catch (e) {}
  var theme = saved || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  root.setAttribute('data-theme', theme);
  root.classList.add('js');
  document.addEventListener('click', function (event) {
    if (!event.target.closest('[data-theme-toggle]')) return;
    theme = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    root.setAttribute('data-theme', theme);
    try { localStorage.setItem(key, theme); } catch (e) {}
  });
})();

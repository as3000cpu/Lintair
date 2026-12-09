// Applies the saved theme before first paint (loaded as a blocking script in <head>) so there is no flash.
// Light is the default; the choice is stored in localStorage under "lintair.theme".
(function () {
  var KEY = 'lintair.theme', root = document.documentElement, t = 'light';
  try { var s = localStorage.getItem(KEY); if (s === 'dark' || s === 'light') t = s; } catch (e) { /* storage blocked: default */ }
  root.setAttribute('data-theme', t);
  var m = document.querySelector('meta[name="theme-color"]');
  if (m) m.setAttribute('content', t === 'dark' ? '#08080b' : '#f6f5f2');
})();

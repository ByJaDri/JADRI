// JADRI - tema claro / oscuro / del sistema
// Se carga en el <head> para aplicar el tema antes de pintar la página (sin parpadeo).
(() => {
  const KEY = 'jadri-theme';
  const media = matchMedia('(prefers-color-scheme: dark)');
  const listeners = [];
  let pref = localStorage.getItem(KEY) || 'system'; // 'system' | 'light' | 'dark'

  const resolved = () => (pref === 'system' ? (media.matches ? 'dark' : 'light') : pref);

  function apply() {
    document.documentElement.dataset.theme = resolved();
    for (const fn of listeners) fn(resolved(), pref);
  }

  media.addEventListener('change', () => { if (pref === 'system') apply(); });

  window.JadriTheme = {
    get pref() { return pref; },
    get resolved() { return resolved(); },
    set(p) {
      pref = ['system', 'light', 'dark'].includes(p) ? p : 'system';
      localStorage.setItem(KEY, pref);
      apply();
    },
    onChange(fn) { listeners.push(fn); },
  };
  apply();
})();

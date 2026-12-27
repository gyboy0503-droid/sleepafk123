/* Shared by the ordering page and the staff workspace. Load synchronously in head. */
(() => {
  'use strict';

  const storageKey = 'jiedezhu.theme';
  const root = document.documentElement;
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  const lightThemeColor = themeMeta?.content || '#f8f5ed';
  const darkThemeColor = lightThemeColor === '#15263d' ? '#101b2b' : '#151a17';
  let systemTheme;
  let preference = null;

  try { preference = validTheme(localStorage.getItem(storageKey)); } catch {}
  try { systemTheme = window.matchMedia('(prefers-color-scheme: dark)'); } catch {}

  function validTheme(value) {
    return value === 'dark' || value === 'light' ? value : null;
  }

  function preferredTheme() {
    return preference || (systemTheme?.matches ? 'dark' : 'light');
  }

  function updateButtons(theme) {
    const dark = theme === 'dark';
    const nextLabel = dark ? '淺色模式' : '深色模式';
    for (const button of document.querySelectorAll('.theme-toggle, [data-theme-toggle]')) {
      button.setAttribute('aria-pressed', String(dark));
      button.setAttribute('aria-label', `切換為${nextLabel}`);
      button.setAttribute('title', `切換為${nextLabel}（目前為${dark ? '深色' : '淺色'}模式）`);
      const icon = button.querySelector('[data-theme-icon]');
      const label = button.querySelector('[data-theme-label]');
      if (icon) icon.textContent = dark ? '☀' : '☾';
      if (label) label.textContent = nextLabel;
    }
  }

  function applyTheme(theme) {
    root.dataset.theme = theme;
    if (themeMeta) themeMeta.content = theme === 'dark' ? darkThemeColor : lightThemeColor;
    updateButtons(theme);
  }

  // Set the attribute before the browser renders the body, including on reload.
  applyTheme(preferredTheme());

  function bindButtons() {
    updateButtons(root.dataset.theme);
    document.addEventListener('click', event => {
      const button = event.target?.closest?.('.theme-toggle, [data-theme-toggle]');
      if (!button || button.disabled) return;
      preference = root.dataset.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(storageKey, preference); } catch {}
      applyTheme(preference);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindButtons, { once: true });
  } else {
    bindButtons();
  }

  const followSystemTheme = () => { if (!preference) applyTheme(preferredTheme()); };
  if (systemTheme?.addEventListener) systemTheme.addEventListener('change', followSystemTheme);
  else systemTheme?.addListener?.(followSystemTheme);

  // Keep two open pages in sync. Clearing the saved choice restores system mode.
  window.addEventListener('storage', event => {
    if (event.key !== storageKey && event.key !== null) return;
    preference = validTheme(event.newValue);
    applyTheme(preferredTheme());
  });
})();

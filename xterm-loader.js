// This script loads xterm.js modules and exposes them as globals
// for use in the renderer. It runs before renderer.js.
(function() {
  try {
    // Try loading from node_modules (works in Electron with nodeIntegration or via preload)
    // Since we can't require() in renderer with contextIsolation, we dynamically load the UMD builds
    const basePath = document.currentScript ? document.currentScript.src.replace(/[^/]*$/, '') : '';

    function loadScript(src) {
      return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.onload = resolve;
        script.onerror = reject;
        document.head.appendChild(script);
      });
    }

    function loadCSS(href) {
      return new Promise((resolve) => {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = href;
        link.onload = resolve;
        link.onerror = resolve; // Don't block on CSS failure
        document.head.appendChild(link);
      });
    }

    // Bundled with the app only. (A CDN fallback used to load remote code into
    // a renderer that can run shell commands; the CSP now forbids it anyway.)
    const localBase = './node_modules/@xterm';
    const warn = (what) => (e) => console.warn('[xterm-loader] failed to load ' + what, e && e.target && e.target.src);

    async function init() {
      // Load CSS
      await loadCSS(`${localBase}/xterm/css/xterm.css`);

      // Load xterm.js
      await loadScript(`${localBase}/xterm/lib/xterm.js`).catch(warn('xterm'));

      // Load fit addon
      await loadScript(`${localBase}/addon-fit/lib/addon-fit.js`).catch(warn('addon-fit'));

      // Load web-links addon
      await loadScript(`${localBase}/addon-web-links/lib/addon-web-links.js`).catch(warn('addon-web-links'));

      // Load search addon
      await loadScript(`${localBase}/addon-search/lib/addon-search.js`).catch(warn('addon-search'));

      // Load unicode11 addon (fixes emoji width calculation)
      await loadScript(`${localBase}/addon-unicode11/lib/addon-unicode11.js`).catch(warn('addon-unicode11'));
    }

    // Store promise for renderer to await
    window.__xtermReady = init();
  } catch (e) {
    console.warn('Failed to load xterm:', e);
    window.__xtermReady = Promise.resolve();
  }
})();

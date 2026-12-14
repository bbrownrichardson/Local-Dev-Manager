// ── Terminal (xterm.js) -- Multi-tab ───────────────────────────────
(function () {
  const S = App.state;
  const { showCtxMenu, esc } = App.utils;

  const terminalThemes = {
    dark: {
      background: '#0a0a0a', foreground: '#cccccc', cursor: '#6c5ce7',
      selectionBackground: 'rgba(108, 92, 231, 0.3)',
      black: '#0a0a0a', red: '#e17055', green: '#00b894', yellow: '#fdcb6e',
      blue: '#74b9ff', magenta: '#a29bfe', cyan: '#81ecec', white: '#dfe6e9',
      brightBlack: '#636e72', brightRed: '#ff7675', brightGreen: '#55efc4',
      brightYellow: '#ffeaa7', brightBlue: '#74b9ff', brightMagenta: '#a29bfe',
      brightCyan: '#81ecec', brightWhite: '#ffffff',
    },
    light: {
      background: '#f8f8f8', foreground: '#383a42', cursor: '#6c5ce7',
      selectionBackground: 'rgba(108, 92, 231, 0.2)',
      black: '#383a42', red: '#e45649', green: '#50a14f', yellow: '#c18401',
      blue: '#4078f2', magenta: '#a626a4', cyan: '#0184bc', white: '#a0a1a7',
      brightBlack: '#4f525e', brightRed: '#e06c75', brightGreen: '#98c379',
      brightYellow: '#e5c07b', brightBlue: '#61afef', brightMagenta: '#c678dd',
      brightCyan: '#56b6c2', brightWhite: '#ffffff',
    },
  };

  function resolveTerminalTheme() {
    if (S.terminalThemeSetting === 'system') {
      return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    }
    return S.terminalThemeSetting;
  }

  function getTerminalTheme() {
    return terminalThemes[resolveTerminalTheme()] || terminalThemes.dark;
  }

  function applyTerminalTheme() {
    const theme = getTerminalTheme();
    Object.values(S.activeTerminals).forEach(({ term }) => {
      if (term) term.options.theme = theme;
    });
    document.querySelectorAll('.terminal-container').forEach(el => {
      el.style.background = theme.background;
    });
    document.documentElement.style.setProperty('--log-bg', theme.background);
    document.documentElement.style.setProperty('--log-text', theme.foreground);
  }

  function applyTerminalFontSize() {
    Object.values(S.activeTerminals).forEach((entry) => {
      if (entry.term) {
        entry.term.options.fontSize = S.terminalFontSize;
        fitIfVisible(entry);
      }
    });
  }

  // Open a link clicked in a terminal in the default browser, honouring the
  // "Terminal links" setting ('cmd' = Cmd/Ctrl+click, 'click' = plain click).
  function openTerminalLink(e, url) {
    const needsModifier = S.terminalLinkClick !== 'click';
    if (needsModifier && !(e && (e.metaKey || e.ctrlKey))) return;
    if (!/^https?:\/\//i.test(url)) return;
    window.api.openUrl(url);
  }

  function makeTerminalInstance() {
    return new Terminal({
      cursorBlink: true,
      fontSize: S.terminalFontSize,
      fontFamily: "'SF Mono', Monaco, 'Cascadia Code', monospace",
      theme: getTerminalTheme(),
      allowProposedApi: true,
      // OSC 8 hyperlinks (Claude Code etc.). Without this, xterm shows a
      // confirm() and calls window.open(), i.e. an in-app mini window.
      linkHandler: { activate: openTerminalLink, allowNonHttpProtocols: false },
    });
  }

  function ensureProjectTabs(projectId) {
    if (!S.projectTerminalTabs[projectId]) {
      const firstId = projectId + ':0';
      S.projectTerminalTabs[projectId] = { tabs: [{ id: firstId, label: '1' }], activeTab: firstId, nextIdx: 1 };
    }
    return S.projectTerminalTabs[projectId];
  }

  function tabDisplayName(t, i) {
    if (t.name) return t.name;
    if (t.aiKey) return t.aiLabel || t.aiKey;
    return String(i + 1);
  }

  function renderTerminalTabsBar(project) {
    const bar = document.getElementById('terminal-tabs-bar');
    if (!bar) return;
    const state = ensureProjectTabs(project.id);
    bar.innerHTML = state.tabs.map((t, i) => {
      var isAi = t.aiKey;
      var aiTool = isAi ? App.aiTools[t.aiKey] : null;
      var logo = isAi ? (aiTool ? aiTool.logo : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><path d="M12 8v4l2.5 2.5"/></svg>') : '';
      var tabLabel = (isAi ? '<span class="term-tab-ai-logo">' + logo + '</span>' : '') +
        '<span class="term-tab-label">' + esc(tabDisplayName(t, i)) + '</span>';
      return '<button class="term-tab ' + (t.id === state.activeTab ? 'active' : '') + (isAi ? ' term-tab-ai' : '') + '" data-tid="' + esc(t.id) + '" title="Double-click to rename">' +
        tabLabel + (state.tabs.length > 1 ? '<span class="term-tab-close" data-tid="' + esc(t.id) + '">&times;</span>' : '') +
      '</button>';
    }).join('') + '<button class="term-tab term-tab-add" id="btn-add-term" title="New terminal (Cmd+T)">+</button>';

    bar.querySelectorAll('.term-tab:not(.term-tab-add)').forEach(btn => {
      const tid = btn.dataset.tid;
      btn.addEventListener('click', (e) => {
        if (e.target.classList.contains('term-tab-close')) return;
        if (btn.querySelector('.term-tab-rename')) return;
        if (tid !== state.activeTab) switchToTerminal(project, tid);
      });
      btn.addEventListener('dblclick', (e) => {
        if (e.target.classList.contains('term-tab-close')) return;
        startRenameTab(project, tid);
      });
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const tab = state.tabs.find(t => t.id === tid);
        showCtxMenu(e.clientX, e.clientY, [
          { label: 'Rename…', action: () => startRenameTab(project, tid) },
          ...(tab && tab.name ? [{ label: 'Reset Name', action: () => { delete tab.name; renderTerminalTabsBar(project); } }] : []),
          ...(state.tabs.length > 1 ? ['---', { label: 'Close', action: () => closeTerminalTab(project, tid) }] : []),
        ]);
      });
    });

    bar.querySelectorAll('.term-tab-close').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await closeTerminalTab(project, btn.dataset.tid);
      });
    });

    const addBtn = document.getElementById('btn-add-term');
    if (addBtn) addBtn.addEventListener('click', () => addTerminalTab(project));

    const activeBtn = bar.querySelector('.term-tab.active');
    if (activeBtn) activeBtn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // Inline rename: swap the tab's label for an input. Enter/blur saves,
  // Escape cancels, an empty name resets to the default label.
  function startRenameTab(project, terminalId) {
    const bar = document.getElementById('terminal-tabs-bar');
    if (!bar) return;
    const state = ensureProjectTabs(project.id);
    const idx = state.tabs.findIndex(t => t.id === terminalId);
    if (idx === -1) return;
    const tab = state.tabs[idx];
    const btn = Array.from(bar.querySelectorAll('.term-tab')).find(b => b.dataset.tid === terminalId);
    const labelEl = btn && btn.querySelector('.term-tab-label');
    if (!labelEl) return;

    const input = document.createElement('input');
    input.className = 'term-tab-rename';
    input.value = tabDisplayName(tab, idx);
    input.maxLength = 40;
    input.spellcheck = false;
    labelEl.replaceWith(input);
    input.focus();
    input.select();

    let done = false;
    const finish = (save) => {
      if (done) return;
      done = true;
      if (save) {
        const v = input.value.trim();
        if (v) tab.name = v; else delete tab.name;
      }
      renderTerminalTabsBar(project);
      const entry = S.activeTerminals[state.activeTab];
      if (entry && entry.term) entry.term.focus();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('dblclick', (e) => e.stopPropagation());
  }

  async function addTerminalTab(project, opts) {
    const state = ensureProjectTabs(project.id);
    const newId = project.id + ':' + state.nextIdx;
    const tab = { id: newId, label: '' + (state.nextIdx + 1) };
    if (opts && opts.aiKey) {
      tab.aiKey = opts.aiKey;
      tab.aiLabel = opts.aiLabel || opts.aiKey;
    }
    if (opts && opts.prepend) {
      state.tabs.unshift(tab);
    } else {
      state.tabs.push(tab);
    }
    state.nextIdx++;
    state.activeTab = newId;
    renderTerminalTabsBar(project);
    await mountTerminal(project, newId);
    if (opts && opts.command) {
      // Small delay to let the PTY initialize before sending the command
      setTimeout(() => { window.api.writeTerminal(newId, opts.command + '\n'); }, 300);
    }
    return newId;
  }

  // Dispose the renderer-side xterm for a terminal (does not touch the pty).
  function disposeTerminal(terminalId) {
    const entry = S.activeTerminals[terminalId];
    if (!entry) return;
    if (entry.resizeObserver) entry.resizeObserver.disconnect();
    try { entry.term.dispose(); } catch (_) {}
    if (entry.el && entry.el.parentNode) entry.el.parentNode.removeChild(entry.el);
    delete S.activeTerminals[terminalId];
  }

  async function closeTerminalTab(project, terminalId) {
    const state = ensureProjectTabs(project.id);
    if (state.tabs.length <= 1) return;

    await window.api.destroyTerminal(terminalId);
    disposeTerminal(terminalId);

    const closedIdx = state.tabs.findIndex(t => t.id === terminalId);
    state.tabs = state.tabs.filter(t => t.id !== terminalId);
    if (state.activeTab === terminalId) {
      state.activeTab = state.tabs[Math.min(Math.max(closedIdx, 0), state.tabs.length - 1)].id;
    }
    renderTerminalTabsBar(project);
    await mountTerminal(project, state.activeTab);
  }

  async function switchToTerminal(project, terminalId) {
    const state = ensureProjectTabs(project.id);
    state.activeTab = terminalId;
    renderTerminalTabsBar(project);
    await mountTerminal(project, terminalId);
  }

  function isActiveTerminal(projectId, terminalId) {
    const state = S.projectTerminalTabs[projectId];
    return S.selectedId === projectId && S.activeDetailTab === 'terminal' && state && state.activeTab === terminalId;
  }

  function fitIfVisible(entry) {
    if (!entry || !entry.el || !entry.el.isConnected || entry.el.offsetParent === null) return;
    try { entry.fitAddon.fit(); } catch (_) {}
  }

  // Put an existing terminal's element into the (possibly freshly rendered)
  // container, hiding any siblings. The xterm instance itself is never torn
  // down on tab/project switches, so its screen and scrollback stay intact
  // and it keeps receiving output while hidden.
  function attachTerminal(entry, container) {
    // Detach other terminals' hosts and any placeholder text. Detached hosts
    // keep their xterm alive and are re-attached when their tab is shown.
    for (const child of Array.from(container.children)) {
      if (child !== entry.el) container.removeChild(child);
    }
    if (entry.el.parentNode !== container) container.appendChild(entry.el);
    entry.attached = true;
    fitIfVisible(entry);
    try { entry.term.refresh(0, entry.term.rows - 1); } catch (_) {}
    entry.term.focus();
  }

  async function createTerminalEntry(project, terminalId, container) {
    const term = makeTerminalInstance();
    const fitAddon = new FitAddon.FitAddon();
    term.loadAddon(fitAddon);

    if (typeof Unicode11Addon !== 'undefined') {
      try {
        const unicode11 = new Unicode11Addon.Unicode11Addon();
        term.loadAddon(unicode11);
        term.unicode.activeVersion = '11';
      } catch (_) {}
    }

    // Each terminal gets its own host element. Listeners live on that element,
    // so they belong to exactly one terminal and go away with it.
    const el = document.createElement('div');
    el.className = 'term-host';
    el.dataset.tid = terminalId;
    for (const child of Array.from(container.children)) container.removeChild(child);
    container.appendChild(el);

    term.open(el);
    try { fitAddon.fit(); } catch (_) {}

    let searchAddon = null;
    if (typeof SearchAddon !== 'undefined') {
      try {
        searchAddon = new SearchAddon.SearchAddon();
        term.loadAddon(searchAddon);
      } catch (_) {}
    }

    if (typeof WebLinksAddon !== 'undefined') {
      try {
        const webLinks = new WebLinksAddon.WebLinksAddon(openTerminalLink);
        term.loadAddon(webLinks);
      } catch (_) {}
    }

    el.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      const files = Array.from(e.dataTransfer.files);
      if (!files.length) return;
      const paths = files.map(f => {
        const p = f.path;
        return p.includes(' ') ? '"' + p + '"' : p;
      }).join(' ');
      window.api.writeTerminal(terminalId, paths);
      term.focus();
    });

    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const selected = term.getSelection();
      showCtxMenu(e.clientX, e.clientY, [
        ...(selected ? [{ label: 'Copy', action: () => navigator.clipboard.writeText(selected) }] : []),
        { label: 'Paste', action: async () => {
          try {
            const t = await navigator.clipboard.readText();
            if (t) { term.paste(t); term.focus(); }
          } catch (_) {}
        }},
        '---',
        { label: 'Clear', action: () => term.clear() },
      ]);
    });

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const meta = e.metaKey || e.ctrlKey;

      if (e.key === 'Enter' && e.shiftKey) {
        e.preventDefault();
        window.api.writeTerminal(terminalId, '\n');
        return false;
      }
      if (meta && e.key === 'f') { e.preventDefault(); openTerminalSearch(); return false; }
      if (meta && e.key === 'k') { e.preventDefault(); term.clear(); return false; }
      if (meta && e.key === 't') {
        e.preventDefault();
        var proj = S.projects.find(function (p) { return p.id === S.selectedId; });
        if (proj) addTerminalTab(proj);
        return false;
      }
      // Font zoom (Cmd+Plus/Minus/0) is handled by the global shortcuts handler in shortcuts.js
      // so that it works whether xterm has focus or not. Let these events bubble.
      return true;
    });
    term.onData((data) => { window.api.writeTerminal(terminalId, data); });
    term.onResize(({ cols, rows }) => { window.api.resizeTerminal(terminalId, cols, rows); });

    const entry = { term, fitAddon, searchAddon, el, projectId: project.id, attached: true };
    entry.resizeObserver = new ResizeObserver(() => fitIfVisible(entry));
    entry.resizeObserver.observe(el);
    S.activeTerminals[terminalId] = entry;

    const result = await window.api.createTerminal(terminalId, project.id, project.path);
    if (result && result.error) {
      term.writeln('\r\n\x1b[31m' + result.error + '\x1b[0m');
      return entry;
    }

    // Sync pty size to xterm BEFORE replaying buffer so any new output
    // (and any redraw triggered below) is generated at the right grid.
    try { window.api.resizeTerminal(terminalId, term.cols, term.rows); } catch (_) {}

    // Only reached when the pty outlived the renderer's xterm (e.g. a window
    // reload). Replay the rolling buffer, then nudge the pty size so a running
    // TUI repaints over whatever partial frame the buffer started with.
    if (result && result.alreadyRunning && result.buffer) {
      term.write(result.buffer);
      const cols = term.cols;
      const rows = term.rows;
      if (rows > 1) {
        setTimeout(() => {
          try { window.api.resizeTerminal(terminalId, cols, rows - 1); } catch (_) {}
          setTimeout(() => {
            try { window.api.resizeTerminal(terminalId, cols, rows); } catch (_) {}
          }, 100);
        }, 50);
      }
    }
    return entry;
  }

  const pendingCreates = {}; // terminalId -> Promise, so concurrent mounts don't create twice

  async function mountTerminal(project, terminalId) {
    const container = document.getElementById('terminal-container');
    if (!container) return;

    if (window.__xtermReady) await window.__xtermReady;
    if (typeof Terminal === 'undefined') {
      container.textContent = 'xterm.js not loaded. Run: npm install @xterm/xterm @xterm/addon-fit';
      return;
    }

    const existing = S.activeTerminals[terminalId];
    if (existing) {
      // The user may have switched elsewhere while we awaited.
      if (!isActiveTerminal(project.id, terminalId)) return;
      const c = document.getElementById('terminal-container');
      if (c) attachTerminal(existing, c);
      return;
    }

    if (!pendingCreates[terminalId]) {
      pendingCreates[terminalId] = createTerminalEntry(project, terminalId, container)
        .finally(() => { delete pendingCreates[terminalId]; });
    }
    const entry = await pendingCreates[terminalId];
    if (!entry || !isActiveTerminal(project.id, terminalId)) return;
    const c = document.getElementById('terminal-container');
    if (c) attachTerminal(entry, c);
  }

  async function initTerminal(project) {
    const state = ensureProjectTabs(project.id);
    renderTerminalTabsBar(project);
    await mountTerminal(project, state.activeTab);
  }

  // ── Terminal Search ──────────────────────────────────────────────
  function getActiveSearchAddon() {
    if (!S.selectedId) return null;
    const state = S.projectTerminalTabs[S.selectedId];
    if (!state) return null;
    const entry = S.activeTerminals[state.activeTab];
    return entry && entry.searchAddon ? entry.searchAddon : null;
  }

  function openTerminalSearch() {
    const bar = document.getElementById('terminal-search-bar');
    const input = document.getElementById('terminal-search-input');
    if (!bar || !input) return;
    bar.style.display = 'flex';
    input.onkeydown = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeTerminalSearch(); }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doTerminalSearch('next'); }
      if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); doTerminalSearch('prev'); }
    };
    input.focus();
    input.select();
  }

  function closeTerminalSearch() {
    const bar = document.getElementById('terminal-search-bar');
    const input = document.getElementById('terminal-search-input');
    const count = document.getElementById('terminal-search-count');
    if (bar) bar.style.display = 'none';
    if (input) input.value = '';
    if (count) count.textContent = '';
    const addon = getActiveSearchAddon();
    if (addon) addon.clearDecorations();
    const state = S.projectTerminalTabs[S.selectedId];
    if (state && S.activeTerminals[state.activeTab]) S.activeTerminals[state.activeTab].term.focus();
  }

  function doTerminalSearch(direction) {
    const addon = getActiveSearchAddon();
    const input = document.getElementById('terminal-search-input');
    if (!addon || !input || !input.value) return;
    const opts = {
      regex: false, wholeWord: false, caseSensitive: false,
      incremental: direction === 'next',
      decorations: {
        matchBackground: '#7c4dff40', matchBorder: '#7c4dff', matchOverviewRuler: '#7c4dff',
        activeMatchBackground: '#ffb86c', activeMatchBorder: '#ff9500', activeMatchColorOverviewRuler: '#ff9500',
      }
    };
    if (direction === 'prev') addon.findPrevious(input.value, opts);
    else addon.findNext(input.value, opts);
  }

  // Wire up search bar events (delegated)
  document.addEventListener('click', (e) => {
    if (e.target.id === 'terminal-search-next') doTerminalSearch('next');
    if (e.target.id === 'terminal-search-prev') doTerminalSearch('prev');
    if (e.target.id === 'terminal-search-close') closeTerminalSearch();
  });
  document.addEventListener('input', (e) => {
    if (e.target.id === 'terminal-search-input') doTerminalSearch('next');
  });
  document.addEventListener('keydown', (e) => {
    if (e.target.id === 'terminal-search-input') {
      if (e.key === 'Escape') { e.preventDefault(); closeTerminalSearch(); }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doTerminalSearch('next'); }
      if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); doTerminalSearch('prev'); }
    }
  });

  // Listen for PTY output
  window.api.onTerminalData(({ id, data }) => {
    if (S.activeTerminals[id] && S.activeTerminals[id].term) {
      S.activeTerminals[id].term.write(data);
    }
  });

  window.api.onTerminalExit(({ id }) => {
    if (S.activeTerminals[id] && S.activeTerminals[id].term) {
      S.activeTerminals[id].term.writeln('\r\n\x1b[90m[Process exited]\x1b[0m');
    }
  });

  App.terminal = {
    initTerminal, mountTerminal, addTerminalTab, closeTerminalTab, switchToTerminal,
    ensureProjectTabs, renderTerminalTabsBar, disposeTerminal, startRenameTab,
    applyTerminalFontSize, applyTerminalTheme, resolveTerminalTheme, getTerminalTheme,
    openTerminalSearch, closeTerminalSearch, doTerminalSearch,
    makeTerminalInstance, getActiveSearchAddon,
  };
})();

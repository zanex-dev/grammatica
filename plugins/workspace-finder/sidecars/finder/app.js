(() => {
  const $ = (id) => document.getElementById(id);
  const TOKEN = document.querySelector('meta[name="wf-token"]')?.getAttribute('content') || '';

  const state = {
    mode: 'recent',      // 'recent' | configured root ID
    view: 'grid',        // 'grid' | 'list'
    sort: 'mtime',       // 'mtime' | 'name'
    query: '',
    roots: [],
    currentDir: '',
    parentDir: null,
    breadcrumbs: [],
    items: [],
    recent: null,
  };

  let toastTimer = null;
  function showToast(msg, isError = false) {
    const el = $('toast');
    el.textContent = msg;
    el.style.borderColor = isError ? '#ef4444' : 'var(--wf-primary)';
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2800);
  }

  async function apiGet(url) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    const res = await f(url, { method: 'GET' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function runAction(kind, targetPath) {
    try {
      let res;
      if (window.sidecar?.fetch) {
        res = await window.sidecar.fetch('/api/action', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind, path: targetPath }),
        });
      } else {
        const qs = new URLSearchParams({ kind, path: targetPath, wftoken: TOKEN });
        res = await fetch(`/api/action?${qs.toString()}`, { method: 'GET' });
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.ok) {
        showToast(`✓ ${data.message || '操作成功'}`);
      } else {
        showToast(`✗ ${data.error || '执行失败'}`, true);
      }
    } catch (err) {
      showToast(`✗ 请求失败: ${err.message}`, true);
    }
  }

  function previewNative(item) {
    if (item.isDir) {
      openFolderInPanel(item.path, item.rootId);
      return;
    }
    if (window.sidecar?.ui?.toggleAuxPane && item.uri) {
      window.sidecar.ui.toggleAuxPane({ tabType: 'fileView', uri: item.uri });
    } else {
      runAction('open_default', item.path);
    }
  }

  function formatTime(ms) {
    if (!ms) return '';
    const diff = Date.now() - ms;
    if (diff < 60_000) return '刚刚';
    if (diff < 3600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86400_000) return `${Math.floor(diff / 3600_000)} 小时前`;
    const d = new Date(ms);
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function formatSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function iconFor(item) {
    if (item.isDir) return '📁';
    const e = item.ext;
    if (item.isImage) return '🖼️';
    if (['.mp4', '.mov', '.webm', '.mkv'].includes(e)) return '🎬';
    if (['.mp3', '.wav', '.ogg', '.flac'].includes(e)) return '🎵';
    if (['.md', '.txt', '.pdf'].includes(e)) return '📄';
    if (['.json', '.yaml', '.yml', '.toml'].includes(e)) return '⚙️';
    if (['.py', '.js', '.ts', '.tsx', '.ps1', '.cmd', '.sh'].includes(e)) return '💻';
    if (['.zip', '.7z', '.rar', '.tar', '.gz'].includes(e)) return '📦';
    return '📄';
  }

  function thumbUrl(item) {
    return `/api/thumb?path=${encodeURIComponent(item.path)}&t=${Math.floor(item.mtime)}`;
  }

  function sortItems(list) {
    const arr = [...list];
    arr.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      if (state.sort === 'mtime') return b.mtime - a.mtime;
      return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
    });
    return arr;
  }

  function filterItems(list) {
    const q = state.query.trim().toLowerCase();
    if (!q) return list;
    return list.filter((it) => it.name.toLowerCase().includes(q) || (it.relDir || '').toLowerCase().includes(q) || (it.relPath || '').toLowerCase().includes(q));
  }

  async function loadRecent() {
    const data = await apiGet('/api/recent');
    state.roots = data.roots || [];
    state.recent = data;
    render();
  }

  async function openFolderInPanel(dirPath, rootHint) {
    const qs = dirPath ? `?dir=${encodeURIComponent(dirPath)}` : '';
    const data = await apiGet(`/api/list${qs}`);
    if (data.error) {
      showToast(data.error, true);
      return;
    }
    state.roots = data.roots || [];
    state.mode = data.rootId || rootHint || 'primary';
    state.currentDir = data.currentDir;
    state.parentDir = data.parentDir;
    state.breadcrumbs = data.breadcrumbs || [];
    state.items = data.items || [];
    syncTabsUI();
    render();
  }

  function syncTabsUI() {
    document.querySelectorAll('.mode-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mode === state.mode);
    });
    $('btn-view').textContent = state.view === 'grid' ? '▦ 网格' : '☰ 列表';
    $('btn-sort').textContent = state.sort === 'mtime' ? '🕒 最新' : '🔤 名称';
    $('crumb-bar').classList.toggle('hidden', state.mode === 'recent');
  }

  function renderCrumbs() {
    if (state.mode === 'recent') return;
    $('btn-up').disabled = !state.parentDir;
    const box = $('crumbs');
    box.innerHTML = '';
    state.breadcrumbs.forEach((c, idx) => {
      if (idx > 0) {
        const sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.textContent = '›';
        box.appendChild(sep);
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'crumb-item' + (idx === state.breadcrumbs.length - 1 ? ' current' : '');
      btn.textContent = c.name;
      btn.addEventListener('click', () => openFolderInPanel(c.path, state.mode));
      box.appendChild(btn);
    });
  }

  function buildItemElement(item, showRelDir = false) {
    if (state.view === 'list' || item.isDir) {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.addEventListener('contextmenu', (e) => openContextMenu(e, item));

      const th = document.createElement('div');
      th.className = 'row-thumb';
      if (item.isImage) {
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.src = thumbUrl(item);
        img.alt = item.name;
        th.appendChild(img);
      } else {
        th.textContent = iconFor(item);
      }
      th.addEventListener('click', () => previewNative(item));

      const main = document.createElement('div');
      main.className = 'row-main';
      const nm = document.createElement('div');
      nm.className = 'row-name';
      nm.textContent = item.name;
      const sub = document.createElement('div');
      sub.className = 'row-sub';
      const parts = [];
      if (showRelDir && item.relDir) parts.push(item.relDir);
      parts.push(formatTime(item.mtime));
      if (!item.isDir && item.size) parts.push(formatSize(item.size));
      sub.textContent = parts.filter(Boolean).join(' · ');
      main.append(nm, sub);
      main.addEventListener('click', () => previewNative(item));

      const btns = document.createElement('div');
      btns.className = 'row-btns';

      const bReveal = document.createElement('button');
      bReveal.type = 'button';
      bReveal.className = 'mini-btn reveal';
      bReveal.textContent = item.isDir ? '📂 弹窗打开' : '📂 定位';
      bReveal.title = '在 Windows 资源管理器中打开并高亮选中';
      bReveal.addEventListener('click', (e) => { e.stopPropagation(); runAction('reveal', item.path); });
      btns.appendChild(bReveal);

      if (!item.isDir) {
        const bCopy = document.createElement('button');
        bCopy.type = 'button';
        bCopy.className = 'mini-btn';
        bCopy.textContent = '📋 复制文件';
        bCopy.title = '复制原文件本身，切去网页/聊天框直接 Ctrl+V 粘贴上传';
        bCopy.addEventListener('click', (e) => { e.stopPropagation(); runAction('copy_file', item.path); });
        btns.appendChild(bCopy);

        const bOpen = document.createElement('button');
        bOpen.type = 'button';
        bOpen.className = 'mini-btn';
        bOpen.textContent = '🚀 打开';
        bOpen.title = '用系统默认程序打开';
        bOpen.addEventListener('click', (e) => { e.stopPropagation(); runAction('open_default', item.path); });
        btns.appendChild(bOpen);
      }

      row.append(th, main, btns);
      return row;
    }

    // Grid card for files
    const card = document.createElement('div');
    card.className = 'asset-card';
    card.addEventListener('contextmenu', (e) => openContextMenu(e, item));

    const tw = document.createElement('div');
    tw.className = 'thumb-wrap';
    tw.title = '左键在右侧原生标签页预览｜右键更多菜单';
    if (item.isImage) {
      const img = document.createElement('img');
      img.className = 'thumb-img';
      img.loading = 'lazy';
      img.src = thumbUrl(item);
      img.alt = item.name;
      tw.appendChild(img);
    } else {
      const badge = document.createElement('span');
      badge.className = 'file-badge';
      badge.textContent = iconFor(item);
      tw.appendChild(badge);
    }
    if (item.ext) {
      const pill = document.createElement('span');
      pill.className = 'ext-pill';
      pill.textContent = item.ext.replace('.', '');
      tw.appendChild(pill);
    }
    tw.addEventListener('click', () => previewNative(item));

    const meta = document.createElement('div');
    meta.className = 'asset-meta';
    const nm = document.createElement('div');
    nm.className = 'asset-name';
    nm.textContent = item.name;
    nm.title = item.name;
    const sub = document.createElement('div');
    sub.className = 'asset-sub';
    sub.textContent = `${showRelDir ? item.relDir + ' · ' : ''}${formatTime(item.mtime)}`;
    sub.title = item.path;
    meta.append(nm, sub);
    meta.addEventListener('click', () => previewNative(item));

    const btns = document.createElement('div');
    btns.className = 'card-btns';

    const bReveal = document.createElement('button');
    bReveal.type = 'button';
    bReveal.className = 'mini-btn reveal';
    bReveal.textContent = '📂 定位';
    bReveal.title = '弹出资源管理器并选中此文件';
    bReveal.addEventListener('click', (e) => { e.stopPropagation(); runAction('reveal', item.path); });

    const bCopy = document.createElement('button');
    bCopy.type = 'button';
    bCopy.className = 'mini-btn';
    bCopy.textContent = '📋 复制图';
    bCopy.title = '复制原文件到剪贴板，切去网页直接 Ctrl+V 粘贴';
    if (!item.isImage) bCopy.textContent = '📋 复制';
    bCopy.addEventListener('click', (e) => { e.stopPropagation(); runAction('copy_file', item.path); });

    const bOpen = document.createElement('button');
    bOpen.type = 'button';
    bOpen.className = 'mini-btn';
    bOpen.textContent = '🚀 打开';
    bOpen.title = '用系统默认程序打开';
    bOpen.addEventListener('click', (e) => { e.stopPropagation(); runAction('open_default', item.path); });

    btns.append(bReveal, bCopy, bOpen);
    card.append(tw, meta, btns);
    return card;
  }

  function renderRecent(container) {
    if (!state.recent) {
      container.innerHTML = '<div class="empty-state">正在扫描最近活跃素材…</div>';
      return;
    }

    const folders = filterItems(state.recent.recentFolders || []);
    const images = filterItems(state.recent.recentImages || []);
    const others = filterItems((state.recent.recentFiles || []).filter((f) => !f.isImage)).slice(0, 12);

    if (!folders.length && !images.length && !others.length) {
      container.innerHTML = '<div class="empty-state">没有匹配的最近文件</div>';
      return;
    }

    if (folders.length) {
      const sec = document.createElement('section');
      const h = document.createElement('h2');
      h.className = 'sec-title';
      h.textContent = '📂 最近活跃子目录（点卡片进入目录｜点右侧直接弹出文件夹）';
      sec.appendChild(h);

      const fg = document.createElement('div');
      fg.className = 'folder-grid';
      folders.forEach((f) => {
        const fc = document.createElement('div');
        fc.className = 'folder-card';
        fc.addEventListener('click', () => openFolderInPanel(f.path, f.rootId));
        fc.addEventListener('contextmenu', (e) => openContextMenu(e, { ...f, isDir: true }));

        const info = document.createElement('div');
        info.className = 'folder-info';
        const nm = document.createElement('div');
        nm.className = 'folder-name';
        nm.textContent = `📁 ${f.name}`;
        const sub = document.createElement('div');
        sub.className = 'folder-sub';
        sub.textContent = `${f.relPath} · ${formatTime(f.mtime)}`;
        info.append(nm, sub);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'mini-btn reveal';
        btn.textContent = '📂 弹窗';
        btn.title = '在 Windows 资源管理器中打开此文件夹';
        btn.addEventListener('click', (e) => { e.stopPropagation(); runAction('open_dir', f.path); });

        fc.append(info, btn);
        fg.appendChild(fc);
      });
      sec.appendChild(fg);
      container.appendChild(sec);
    }

    if (images.length) {
      const sec = document.createElement('section');
      const h = document.createElement('h2');
      h.className = 'sec-title';
      h.textContent = `🖼️ 最近生成/修改图片 (${images.length})`;
      sec.appendChild(h);

      const wrap = document.createElement('div');
      wrap.className = state.view === 'grid' ? 'asset-grid' : 'asset-list';
      images.forEach((it) => wrap.appendChild(buildItemElement(it, true)));
      sec.appendChild(wrap);
      container.appendChild(sec);
    }

    if (others.length) {
      const sec = document.createElement('section');
      const h = document.createElement('h2');
      h.className = 'sec-title';
      h.textContent = '📄 最近修改文档与脚本';
      sec.appendChild(h);

      const wrap = document.createElement('div');
      wrap.className = 'asset-list';
      others.forEach((it) => {
        const prevView = state.view;
        state.view = 'list';
        const el = buildItemElement(it, true);
        state.view = prevView;
        wrap.appendChild(el);
      });
      sec.appendChild(wrap);
      container.appendChild(sec);
    }
  }

  function renderDirectory(container) {
    renderCrumbs();
    const filtered = sortItems(filterItems(state.items));
    if (!filtered.length) {
      container.innerHTML = '<div class="empty-state">当前目录为空或无匹配项</div>';
      return;
    }

    const dirs = filtered.filter((i) => i.isDir);
    const files = filtered.filter((i) => !i.isDir);

    if (dirs.length) {
      const sec = document.createElement('section');
      const h = document.createElement('h2');
      h.className = 'sec-title';
      h.textContent = `📁 子文件夹 (${dirs.length})`;
      sec.appendChild(h);
      const list = document.createElement('div');
      list.className = 'asset-list';
      dirs.forEach((d) => list.appendChild(buildItemElement(d, false)));
      sec.appendChild(list);
      container.appendChild(sec);
    }

    if (files.length) {
      const sec = document.createElement('section');
      const h = document.createElement('h2');
      h.className = 'sec-title';
      h.textContent = `📄 文件与素材 (${files.length})`;
      sec.appendChild(h);
      const wrap = document.createElement('div');
      wrap.className = state.view === 'grid' ? 'asset-grid' : 'asset-list';
      files.forEach((f) => wrap.appendChild(buildItemElement(f, false)));
      sec.appendChild(wrap);
      container.appendChild(sec);
    }
  }

  function render() {
    syncTabsUI();
    const box = $('content');
    box.innerHTML = '';
    if (state.mode === 'recent') renderRecent(box);
    else renderDirectory(box);
  }

  // Right-click context menu
  function closeContextMenu() {
    $('ctx-menu').classList.add('hidden');
  }

  function openContextMenu(e, item) {
    e.preventDefault();
    e.stopPropagation();
    const menu = $('ctx-menu');
    menu.innerHTML = '';

    const entries = [
      { label: item.isDir ? '📂 在资源管理器中打开文件夹' : '📂 在资源管理器中定位并高亮选中', fn: () => runAction('reveal', item.path) },
    ];
    if (!item.isDir) {
      entries.push(
        { label: '📋 复制原文件（切去网页直接 Ctrl+V 粘贴）', fn: () => runAction('copy_file', item.path) },
        { label: '👁️ 在右侧原生标签页预览', fn: () => previewNative(item) },
        { sep: true },
        { label: '🚀 用系统默认程序打开', fn: () => runAction('open_default', item.path) },
      );
    } else {
      entries.push(
        { label: '📌 将此文件夹钉到资源管理器「快速访问」', fn: () => runAction('pin_quick_access', item.path) },
        { sep: true },
      );
    }
    entries.push(
      { label: '💻 用 VS Code 打开', fn: () => runAction('open_vscode', item.path) },
      { label: '🔗 复制完整本地路径', fn: () => runAction('copy_path', item.path) },
    );

    for (const ent of entries) {
      if (ent.sep) {
        const s = document.createElement('div');
        s.className = 'ctx-sep';
        menu.appendChild(s);
        continue;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ctx-item';
      b.textContent = ent.label;
      b.addEventListener('click', () => {
        closeContextMenu();
        ent.fn();
      });
      menu.appendChild(b);
    }

    menu.classList.remove('hidden');
    const rect = menu.getBoundingClientRect();
    const x = Math.min(e.clientX, window.innerWidth - rect.width - 8);
    const y = Math.min(e.clientY, window.innerHeight - rect.height - 8);
    menu.style.left = `${Math.max(6, x)}px`;
    menu.style.top = `${Math.max(6, y)}px`;
  }

  document.addEventListener('click', closeContextMenu);
  window.addEventListener('blur', closeContextMenu);

  // Controls
  $('mode-tabs').addEventListener('click', async (e) => {
    const btn = e.target.closest('.mode-tab');
    if (!btn) return;
    const mode = btn.dataset.mode;
    if (mode === 'recent') {
      state.mode = 'recent';
      await loadRecent();
    } else {
      const rootObj = state.roots.find((r) => r.id === mode);
      await openFolderInPanel(rootObj ? rootObj.path : '', mode);
    }
  });

  $('btn-view').addEventListener('click', () => {
    state.view = state.view === 'grid' ? 'list' : 'grid';
    render();
  });

  $('btn-sort').addEventListener('click', () => {
    state.sort = state.sort === 'mtime' ? 'name' : 'mtime';
    render();
  });

  $('btn-refresh').addEventListener('click', () => {
    if (state.mode === 'recent') loadRecent();
    else openFolderInPanel(state.currentDir, state.mode);
  });

  $('search-input').addEventListener('input', (e) => {
    state.query = e.target.value || '';
    render();
  });

  $('btn-up').addEventListener('click', () => {
    if (state.parentDir) openFolderInPanel(state.parentDir, state.mode);
  });

  $('btn-open-cur').addEventListener('click', () => {
    if (state.currentDir) runAction('open_dir', state.currentDir);
  });

  $('btn-pin-cur').addEventListener('click', () => {
    if (state.currentDir) runAction('pin_quick_access', state.currentDir);
  });

  loadRecent().catch((err) => {
    $('content').innerHTML = `<div class="empty-state">加载失败: ${err.message}</div>`;
  });
})();

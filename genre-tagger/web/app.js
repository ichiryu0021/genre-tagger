'use strict';

const state = {
  rows: [],
  byIndex: new Map(),
  total: 0,
  startedAt: 0,
  runId: '',
  running: false,
  summary: null,
  currentIndex: 0,
  currentFraction: 0,
  filter: '',
  status: ''
};

const $ = (id) => document.getElementById(id);

const STATUS_LABEL = {
  written: '已写入',
  'would-write': '待写入',
  unchanged: '已一致',
  skipped: '跳过',
  'skip-unknown': '未定',
  'skip-format': '格式不支持',
  failed: '失败'
};

const TIER_LABEL = { style: '细分', family: '大流派', unknown: '未定' };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m${String(seconds % 60).padStart(2, '0')}s`;
}

function appendPath(value) {
  const textarea = $('paths');
  const current = textarea.value.trim();
  const exists = current.split(/\r?\n/).some((line) => line.trim().toLowerCase() === value.toLowerCase());
  if (exists) return;
  textarea.value = current ? `${current}\n${value}` : value;
}

function paths() {
  return $('paths').value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function refreshHealth() {
  const box = $('health');
  try {
    const data = await fetch('/api/health').then((response) => response.json());
    box.innerHTML = '';
    const chip = (label, value, cls) => {
      const node = el('span', `chip ${cls || ''}`);
      node.innerHTML = '';
      node.append(el('span', null, label));
      const b = el('b', null, value);
      node.append(b);
      return node;
    };
    box.append(chip('模型', data.model.ok ? '就绪' : '缺失', data.model.ok ? 'ok' : 'bad'));
    box.append(chip('ffmpeg', data.ffmpeg.ok ? '就绪' : '缺失', data.ffmpeg.ok ? 'ok' : 'bad'));
    box.append(chip('Node', data.node, 'ok'));
    box.append(chip('版本', data.version));
    if (data.lastSummary && data.lastSummary.runId) {
      $('btnCsv').href = `/api/report/${data.lastSummary.runId}.csv`;
      $('btnJson').href = `/api/report/${data.lastSummary.runId}.json`;
      $('btnCsv').setAttribute('aria-disabled', 'false');
      $('btnJson').setAttribute('aria-disabled', 'false');
    }
    if (data.busy) {
      $('btnStart').disabled = true;
      $('btnStop').disabled = false;
      state.running = true;
    }
  } catch (error) {
    box.innerHTML = '';
    box.append(el('span', 'chip bad', `服务异常：${error.message}`));
  }
}

async function countFiles() {
  const list = paths();
  if (!list.length) return;
  $('scanInfo').textContent = '统计中…';
  try {
    const data = await fetch('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: list, limit: Number($('optLimit').value) || 0 })
    }).then((response) => response.json());
    const warn = data.warnings && data.warnings.length ? `（${data.warnings[0]}）` : '';
    $('scanInfo').textContent = `共 ${data.total} 个文件${warn}`;
  } catch (error) {
    $('scanInfo').textContent = `统计失败：${error.message}`;
  }
}

function updateProgress() {
  const total = state.total || 0;
  const done = state.currentIndex;
  const fraction = total ? Math.min(1, (done + Math.min(state.currentFraction, 1)) / total) : 0;
  $('barFill').style.width = `${(fraction * 100).toFixed(1)}%`;
  $('percent').textContent = `${Math.round(fraction * 100)}%`;
  $('counters').textContent = `${done} / ${total}`;
  const elapsed = state.startedAt ? Date.now() - state.startedAt : 0;
  if (done > 3 && total > done) {
    const perFile = elapsed / done;
    $('eta').textContent = `剩余约 ${fmtDuration(perFile * (total - done))}`;
  }
}

function renderRow(row) {
  const tr = el('tr', row.index % 2 ? 'idx-odd' : '');
  tr.dataset.index = String(row.index);

  tr.append(el('td', null, String(row.index + 1)));

  const statusCell = el('td');
  statusCell.append(el('span', `badge ${row.status}`, STATUS_LABEL[row.status] || row.status));
  tr.append(statusCell);

  const genreCell = el('td');
  const genre = el('div', 'genre');
  genre.append(el('span', 'name', row.label || '—'));
  if (row.tier && row.tier !== 'unknown') {
    genre.append(el('span', `tier ${row.tier}`, TIER_LABEL[row.tier] || row.tier));
  }
  genreCell.append(genre);
  tr.append(genreCell);

  const confCell = el('td');
  const conf = el('div', 'conf');
  const bar = el('div', 'bar-mini');
  const fillValue = Math.max(0, Math.min(1, Number(row.aiConfidence) || 0));
  const fill = el('i');
  fill.style.width = `${(fillValue * 100).toFixed(0)}%`;
  bar.append(fill);
  conf.append(bar);
  conf.append(el('span', null, row.aiConfidence === null ? '—' : `${Math.round(fillValue * 100)}%`));
  confCell.append(conf);
  tr.append(confCell);

  const oldCell = el('td', 'ellipsis', row.oldGenres && row.oldGenres.length ? row.oldGenres.join(' / ') : '—');
  tr.append(oldCell);

  const fileCell = el('td');
  const title = el('div', 'ellipsis', row.title || row.name);
  const sub = el('div', 'ellipsis muted', [row.artist, row.name].filter(Boolean).join(' · '));
  sub.style.fontSize = '11.5px';
  fileCell.append(title, sub);
  if (row.uncertain || row.conflict || row.onlineConflict) {
    const label = row.conflict ? '冲突' : (row.onlineConflict ? '在线不一致' : '待复核');
    const flags = el('span', 'badge skip-unknown', label);
    flags.style.marginLeft = '6px';
    title.append(flags);
  }
  tr.append(fileCell);

  tr.append(el('td', 'muted', fmtDuration(row.ms)));

  tr.addEventListener('click', () => openDrawer(row));
  return tr;
}

function matches(row) {
  if (state.status && row.status !== state.status) return false;
  if (!state.filter) return true;
  const needle = state.filter.toLowerCase();
  return [row.name, row.title, row.artist, row.label, (row.oldGenres || []).join(' ')]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(needle));
}

function rerenderTable() {
  const tbody = $('rows').querySelector('tbody');
  tbody.innerHTML = '';
  const visible = state.rows.filter(matches).slice(-1500);
  for (const row of visible) tbody.append(renderRow(row));
  $('empty').style.display = state.rows.length ? 'none' : 'block';
}

function addRow(row) {
  state.rows.push(row);
  state.byIndex.set(row.index, row);
  state.currentIndex = Math.max(state.currentIndex, row.index + 1);
  state.currentFraction = 0;
  updateProgress();
  updateCards();
  if (!matches(row)) return;
  const tbody = $('rows').querySelector('tbody');
  tbody.append(renderRow(row));
  while (tbody.children.length > 1500) tbody.removeChild(tbody.firstChild);
  const wrap = document.querySelector('.table-wrap');
  if (wrap.scrollTop + wrap.clientHeight > wrap.scrollHeight - 80) {
    wrap.scrollTop = wrap.scrollHeight;
  }
  $('empty').style.display = 'none';
}

function updateCards() {
  const counts = {
    style: 0, family: 0, uncertain: 0, conflict: 0, written: 0, processed: state.rows.length
  };
  const dist = new Map();
  for (const row of state.rows) {
    if (row.tier === 'style') counts.style += 1;
    if (row.tier === 'family') counts.family += 1;
    if (row.uncertain) counts.uncertain += 1;
    if (row.conflict) counts.conflict += 1;
    if (row.status === 'written') counts.written += 1;
    const key = row.familyLabel || (row.label || '未定');
    dist.set(key, (dist.get(key) || 0) + 1);
  }
  $('cProcessed').textContent = String(counts.processed);
  $('cWritten').textContent = String(counts.written);
  $('cStyle').textContent = String(counts.style);
  $('cFamily').textContent = String(counts.family);
  $('cUncertain').textContent = String(counts.uncertain);
  $('cConflict').textContent = String(counts.conflict);

  const box = $('dist');
  box.innerHTML = '';
  const entries = [...dist.entries()].sort((left, right) => right[1] - left[1]).slice(0, 10);
  const max = Math.max(1, ...entries.map((entry) => entry[1]));
  for (const [name, count] of entries) {
    const item = el('div', 'item');
    item.append(el('span', 'name', name));
    const track = el('div', 'track');
    const fill = el('div', 'fill');
    fill.style.width = `${(count / max) * 100}%`;
    track.append(fill);
    item.append(track);
    item.append(el('span', 'num', String(count)));
    box.append(item);
  }
}

function openDrawer(row) {
  const drawer = $('drawer');
  $('drawerTitle').textContent = row.label || row.name;
  const body = $('drawerBody');
  body.innerHTML = '';

  const kv = el('div', 'kv');
  const add = (key, value) => {
    kv.append(el('div', 'k', key));
    kv.append(el('div', 'v', value === undefined || value === null || value === '' ? '—' : String(value)));
  };
  add('状态', STATUS_LABEL[row.status] || row.status);
  add('曲风', `${row.label || '—'}（${TIER_LABEL[row.tier] || row.tier}）`);
  add('来源', row.source === 'local-ai' ? '本地 AI' : row.source);
  add('AI 冠军', row.aiId ? `${row.aiLabel} · ${(row.aiConfidence * 100).toFixed(1)}% · 领先 ${(row.aiMargin * 100).toFixed(1)}%` : '—');
  add('原标签', (row.oldGenres || []).join(' / '));
  add('原标签归类', row.oldId && row.oldId !== 'unknown' ? `${row.oldLabel}（${row.oldFamily}）` : '无法归类（库内自定义）');
  add('标题', row.title);
  add('歌手', row.artist);
  add('专辑', row.album);
  add('时长', fmtDuration(row.durationMs));
  add('用时', fmtDuration(row.ms));
  add('在线目录', row.onlineStatus === 'disabled' ? '未启用' : (row.onlineTags.length ? row.onlineTags.join(' / ') : row.onlineStatus));
  if (row.onlineConflict) add('在线不一致', '在线目录的具体曲风与本地 AI 不同，建议人工复核');
  body.append(kv);

  if (row.reasons && row.reasons.length) {
    body.append(el('h4', null, '判定依据'));
    const ul = el('ul');
    for (const reason of row.reasons) ul.append(el('li', null, reason));
    body.append(ul);
  }

  if (row.aiTop && row.aiTop.length) {
    body.append(el('h4', null, 'AI 前 5 名（视觉主题聚合分）'));
    const ul = el('ul');
    for (const entry of row.aiTop) {
      ul.append(el('li', null, `${entry.label}（${entry.familyLabel}）· ${(entry.score * 100).toFixed(1)}%`));
    }
    body.append(ul);
  }

  if (row.error) {
    body.append(el('h4', null, '错误'));
    body.append(el('div', 'path', row.error));
  }

  body.append(el('h4', null, '文件路径'));
  body.append(el('div', 'path', row.path));

  drawer.hidden = false;
}

function connectEvents() {
  const source = new EventSource('/api/events');

  source.addEventListener('start', (event) => {
    const data = JSON.parse(event.data);
    state.runId = data.runId;
    state.total = data.total;
    state.startedAt = Date.now();
    state.running = true;
    $('phase').textContent = '分析中';
    $('phaseFile').textContent = `${data.total} 个文件${data.options && data.options.write ? ' · 写入模式' : ' · 预演'}`;
    $('btnStart').disabled = true;
    $('btnStop').disabled = false;
    state.rows = [];
    state.byIndex.clear();
    state.currentIndex = 0;
    state.currentFraction = 0;
    $('rows').querySelector('tbody').innerHTML = '';
    updateCards();
    updateProgress();
    if (data.warnings && data.warnings.length) {
      $('hint').textContent = data.warnings.join('；');
    }
  });

  source.addEventListener('log', (event) => {
    const data = JSON.parse(event.data);
    $('phaseFile').textContent = data.message;
  });

  source.addEventListener('file', (event) => {
    const row = JSON.parse(event.data);
    addRow(row);
  });

  source.addEventListener('progress', (event) => {
    const data = JSON.parse(event.data);
    if (typeof data.index === 'number') state.currentIndex = data.index;
    if (typeof data.total === 'number' && data.total) state.total = data.total;
    if (typeof data.fraction === 'number') state.currentFraction = data.fraction;
    if (data.phase === 'ai') $('phase').textContent = '音频推理';
    else if (data.phase === 'online') $('phase').textContent = '在线查询';
    if (data.file) $('phaseFile').textContent = data.file.split(/[\\/]/).pop();
    updateProgress();
  });

  source.addEventListener('done', (event) => {
    const summary = JSON.parse(event.data);
    state.running = false;
    state.summary = summary;
    state.currentIndex = state.total;
    state.currentFraction = 0;
    $('phase').textContent = '完成';
    $('phaseFile').textContent = `用时 ${fmtDuration(summary.elapsedMs)} · 写入 ${summary.written} 首`;
    $('eta').textContent = '';
    $('btnStart').disabled = false;
    $('btnStop').disabled = true;
    updateProgress();
    updateCards();
    $('btnCsv').href = `/api/report/${summary.runId}.csv`;
    $('btnJson').href = `/api/report/${summary.runId}.json`;
    $('btnCsv').setAttribute('aria-disabled', 'false');
    $('btnJson').setAttribute('aria-disabled', 'false');
    const parts = [
      `共 ${summary.total} 首`,
      summary.write ? `写入 ${summary.written}` : '预演未写入',
      `细分 ${summary.style}`,
      `大流派 ${summary.family}`,
      `待复核 ${summary.uncertain}`,
      `冲突 ${summary.conflict}`,
      summary.failed ? `失败 ${summary.failed}` : ''
    ].filter(Boolean);
    $('hint').textContent = parts.join(' · ');
  });

  source.addEventListener('error', (event) => {
    if (!event.data) return;
    try {
      const data = JSON.parse(event.data);
      $('hint').textContent = `任务出错：${data.message}`;
    } catch { /* ignore */ }
    state.running = false;
    $('btnStart').disabled = false;
    $('btnStop').disabled = true;
  });
}

async function start() {
  const list = paths();
  if (!list.length) {
    $('hint').textContent = '先填一个目录或文件路径。';
    return;
  }
  const options = {
    write: $('optWrite').checked,
    offline: $('optOffline').checked,
    onlyMissing: $('optOnlyMissing').checked,
    limit: Number($('optLimit').value) || 0,
    batch: Number($('optBatch').value) || 8
  };
  $('btnStart').disabled = true;
  $('phase').textContent = '准备中';
  $('phaseFile').textContent = '展开范围、加载模型…';
  try {
    const response = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: list, options })
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      throw new Error(error.error || `HTTP ${response.status}`);
    }
    state.runId = '';
  } catch (error) {
    $('hint').textContent = `启动失败：${error.message}`;
    $('btnStart').disabled = false;
  }
}

async function stop() {
  await fetch('/api/cancel', { method: 'POST' }).catch(() => {});
  $('phase').textContent = '正在停止…';
}

async function restore() {
  const runId = state.runId || state.summary?.runId || '';
  const label = runId ? `备份 ${runId}` : '最近一次备份';
  if (!window.confirm(`确定用「${label}」恢复 GENRE 标签？这会覆盖本次写入的结果。`)) return;
  const response = await fetch('/api/restore', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ runId })
  }).then((r) => r.json());
  if (response.error) {
    $('hint').textContent = `恢复失败：${response.error}`;
  } else {
    $('hint').textContent = `已恢复 ${response.restored} 首（失败 ${response.failed} 首）`;
  }
}

function wireWebView2() {
  const bridge = window.chrome && window.chrome.webview;
  if (!bridge) {
    $('pickFolder').title = '当前不在 WebView2 外壳里，可直接粘贴路径';
    return;
  }
  $('pickFolder').addEventListener('click', () => bridge.postMessage({ type: 'pick-folder' }));
  bridge.addEventListener('message', (event) => {
    const data = event.data;
    if (!data) return;
    if (data.type === 'folder-picked' && data.path) {
      appendPath(data.path);
      countFiles();
    }
    if (data.type === 'files-picked' && Array.isArray(data.paths)) {
      for (const path of data.paths) appendPath(path);
      countFiles();
    }
  });
}

function boot() {
  refreshHealth();
  connectEvents();
  wireWebView2();
  $('pickFolder').addEventListener('click', () => {
    if (window.chrome && window.chrome.webview) return;
    $('hint').textContent = '请直接粘贴目录路径；在桌面外壳里可以用“浏览文件夹”。';
  });
  $('btnCount').addEventListener('click', countFiles);
  $('btnClear').addEventListener('click', () => {
    $('paths').value = '';
    $('scanInfo').textContent = '';
  });
  $('btnStart').addEventListener('click', start);
  $('btnStop').addEventListener('click', stop);
  $('btnRestore').addEventListener('click', restore);
  $('btnCsv').addEventListener('click', (event) => {
    if ($('btnCsv').getAttribute('aria-disabled') === 'true') event.preventDefault();
  });
  $('btnJson').addEventListener('click', (event) => {
    if ($('btnJson').getAttribute('aria-disabled') === 'true') event.preventDefault();
  });
  $('search').addEventListener('input', (event) => {
    state.filter = event.target.value.trim();
    rerenderTable();
  });
  $('filterStatus').addEventListener('change', (event) => {
    state.status = event.target.value;
    rerenderTable();
  });
  $('drawerClose').addEventListener('click', () => { $('drawer').hidden = true; });
  $('drawer').addEventListener('click', (event) => {
    if (event.target === $('drawer')) $('drawer').hidden = true;
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') $('drawer').hidden = true;
  });
  setInterval(() => { if (state.running) updateProgress(); }, 1000);
}

boot();

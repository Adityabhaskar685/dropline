// Dropline — client. Talks to the Rust server over JSON + SSE.

const CLIENT = Math.random().toString(36).slice(2);
const SAVE_DEBOUNCE = 350;

const $ = (id) => document.getElementById(id);
const els = {
  room: $('room'), text: $('text'), textMeta: $('textMeta'), saveState: $('saveState'),
  status: $('status'), statusText: $('statusText'),
  addressText: $('addressText'),
  drop: $('drop'), file: $('file'), files: $('files'),
  fileMeta: $('fileMeta'), empty: $('empty'), progress: $('progress'),
  toast: $('toast'), ttl: $('ttl'), role: $('role'),
};

// ------------------------------------------------------------------ theme

const THEME_BUTTONS = [...document.querySelectorAll('[data-theme-choice]')];

function applyTheme(choice) {
  if (choice === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = choice;

  for (const button of THEME_BUTTONS) {
    button.setAttribute('aria-pressed', String(button.dataset.themeChoice === choice));
  }
  try { localStorage.setItem('theme', choice); } catch { /* private mode */ }
}

for (const button of THEME_BUTTONS) {
  button.addEventListener('click', () => applyTheme(button.dataset.themeChoice));
}

let savedTheme = 'auto';
try { savedTheme = localStorage.getItem('theme') || 'auto'; } catch { /* private mode */ }
applyTheme(savedTheme);

let room = '';
let stream = null;
let primed = false;
// The device that created a room holds its token and is the only writer.
// Everyone else views. One writer means no merge conflicts to resolve.
let token = null;
let owner = true;
let saveTimer = null;
let lastPushed = null;

// ------------------------------------------------------------------ chrome

let toastTimer = null;
function toast(message) {
  els.toast.textContent = message;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 1900);
}

function setStatus(live, label) {
  els.status.classList.toggle('live', live);
  els.statusText.textContent = label;
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0)} MB`;
}

function updateTextMeta() {
  const value = els.text.value;
  const chars = value.length;
  const lines = value ? value.split('\n').length : 0;
  els.textMeta.textContent = chars
    ? `${chars.toLocaleString()} chars · ${lines.toLocaleString()} line${lines === 1 ? '' : 's'}`
    : 'empty';
}

async function copyText(value, message) {
  try {
    await navigator.clipboard.writeText(value);
    toast(message);
    return true;
  } catch {
    // Clipboard API needs a secure context; plain http:// on a LAN is not one
    // in some browsers, so fall back to the old selection trick.
    const scratch = document.createElement('textarea');
    scratch.value = value;
    scratch.style.position = 'fixed';
    scratch.style.opacity = '0';
    document.body.append(scratch);
    scratch.select();
    const ok = document.execCommand('copy');
    scratch.remove();
    toast(ok ? message : 'Copy blocked — select and press Ctrl+C');
    return ok;
  }
}

// ------------------------------------------------------------------ rooms

const tokenKey = (name) => `dropline.token.${name}`;

function readToken(name) {
  try { return localStorage.getItem(tokenKey(name)); } catch { return null; }
}

function rememberToken(name, value) {
  if (!value) return;
  token = value;
  try { localStorage.setItem(tokenKey(name), value); } catch { /* private mode */ }
}

/// Writes carry the owner token; reads never need one.
function writeHeaders(extra = {}) {
  return token ? { ...extra, 'X-Dropline-Token': token } : extra;
}

function setMode(isOwner) {
  if (owner === isOwner && primed) return;
  owner = isOwner;

  document.body.classList.toggle('viewing', !owner);
  els.role.hidden = owner;
  els.text.readOnly = !owner;
  els.ttl.disabled = !owner;
  els.text.placeholder = owner
    ? 'Type or paste here.\n\nAnything in this box appears on every device using the same room name, about a third of a second after you stop typing.'
    : 'Nothing here yet. Whatever the other device copies will appear here.';
}

/// A write was refused: another device owns this room. Drop to viewing.
function downgrade() {
  try { localStorage.removeItem(tokenKey(room)); } catch { /* private mode */ }
  token = null;
  setMode(false);
  toast('This room belongs to another device — you can view it, but not change it');
}

function setRoom(name) {
  room = (name || '').trim() || 'default';
  els.room.value = room;
  token = readToken(room);
  try { localStorage.setItem('room', room); } catch { /* private mode */ }
  history.replaceState(null, '', '/' + encodeURIComponent(room));
  els.addressText.textContent = `${location.host}/${room}`;
  connect();
}

function connect() {
  if (stream) stream.close();
  primed = false;
  setStatus(false, 'connecting');

  stream = new EventSource(`/api/events/${encodeURIComponent(room)}`);
  stream.onopen = () => setStatus(true, 'live');
  stream.onerror = () => setStatus(false, 'reconnecting');
  stream.onmessage = (event) => {
    const snapshot = JSON.parse(event.data);

    // An unclaimed room is ours to claim; a claimed one is ours only if our
    // token is the one that claimed it.
    setMode(!snapshot.claimed || Boolean(token));

    // Ignore the echo of our own write. A viewer never types, so only the owner
    // needs protecting from having their own keystrokes overwritten.
    const ours = snapshot.client && snapshot.client === CLIENT;
    const typing = owner && document.activeElement === els.text;
    if (!ours && !typing && snapshot.text !== els.text.value) {
      els.text.value = snapshot.text;
      updateTextMeta();
      els.saveState.textContent = primed ? 'updated from the other device' : 'loaded';
    }
    if (!ours && document.activeElement !== els.ttl) {
      els.ttl.value = String(snapshot.ttl_minutes);
    }
    renderFiles(snapshot.files || []);
    primed = true;
  };
}

function push() {
  if (!owner) return;
  lastPushed = els.text.value;
  els.saveState.textContent = 'saving';
  fetch(`/api/room/${encodeURIComponent(room)}`, {
    method: 'POST',
    headers: writeHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ text: els.text.value, client: CLIENT }),
  })
    .then(async (res) => {
      if (res.status === 403) return downgrade();
      rememberToken(room, (await res.json()).token);
      els.saveState.textContent = 'saved';
    })
    .catch(() => { els.saveState.textContent = 'offline'; setStatus(false, 'offline'); });
}

// ------------------------------------------------------------------ files

const FILE_GLYPH = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>`;

const LINK_GLYPH = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/>
  <path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>`;

const fileUrl = (file, inline) =>
  `${location.origin}/api/file/${encodeURIComponent(room)}/${file.id}${inline ? '?inline' : ''}`;

function renderFiles(files) {
  els.files.replaceChildren();
  els.empty.hidden = files.length > 0;
  els.fileMeta.textContent = files.length
    ? `${files.length} file${files.length === 1 ? '' : 's'} · ${formatSize(files.reduce((n, f) => n + f.size, 0))}`
    : '';
  els.empty.textContent = owner
    ? 'Nothing shared in this room yet.'
    : 'The other device has not shared any files yet.';

  for (const file of files) {
    const isImage = (file.type || '').startsWith('image/');
    const li = document.createElement('li');

    let thumb;
    if (isImage) {
      thumb = document.createElement('img');
      thumb.className = 'thumb';
      thumb.src = fileUrl(file, true);
      thumb.alt = '';
      thumb.loading = 'lazy';
      thumb.onerror = () => {
        const glyph = document.createElement('div');
        glyph.className = 'thumb';
        glyph.innerHTML = FILE_GLYPH;
        thumb.replaceWith(glyph);
      };
    } else {
      thumb = document.createElement('div');
      thumb.className = 'thumb';
      thumb.innerHTML = FILE_GLYPH;
    }

    const info = document.createElement('div');
    info.className = 'fileinfo';
    const link = document.createElement('a');
    // Images and PDFs open in a tab; anything else downloads.
    const previewable = isImage || file.type === 'application/pdf';
    link.href = fileUrl(file, previewable);
    link.textContent = file.name;
    if (previewable) link.target = '_blank';
    else link.download = file.name;
    const detail = document.createElement('small');
    detail.textContent = `${formatSize(file.size)} · ${file.type || 'unknown'}`;
    info.append(link, detail);

    const actions = document.createElement('div');
    actions.className = 'actions';

    const share = document.createElement('button');
    share.className = 'quiet';
    share.title = 'Copy a link to this file';
    share.innerHTML = LINK_GLYPH;
    share.onclick = () => copyText(fileUrl(file, previewable), 'File link copied');

    const remove = document.createElement('button');
    remove.className = 'quiet danger';
    remove.title = 'Remove from this room';
    remove.textContent = '✕';
    remove.onclick = () => {
      fetch(`/api/file/${encodeURIComponent(room)}/${file.id}`, {
        method: 'DELETE',
        headers: writeHeaders(),
      }).then((res) => (res.status === 403 ? downgrade() : toast('File removed')));
    };

    actions.append(share);
    if (owner) actions.append(remove);
    li.append(thumb, info, actions);
    els.files.append(li);
  }
}

async function upload(list) {
  if (!owner) return;
  const files = [...list];
  if (!files.length) return;

  const bar = els.progress.firstElementChild;
  els.progress.hidden = false;
  let failed = 0;

  for (const [index, file] of files.entries()) {
    bar.style.width = `${(index / files.length) * 100}%`;
    try {
      const res = await fetch(`/api/upload/${encodeURIComponent(room)}`, {
        method: 'POST',
        headers: writeHeaders({
          'Content-Type': file.type || 'application/octet-stream',
          'X-Filename': encodeURIComponent(file.name),
        }),
        body: file,
      });
      if (res.status === 403) {
        downgrade();
        break;
      }
      if (!res.ok) {
        failed += 1;
        toast(res.status === 413 ? `${file.name} exceeds the size limit` : `${file.name} failed to upload`);
      } else {
        rememberToken(room, (await res.json()).token);
      }
    } catch {
      failed += 1;
      toast(`${file.name} failed to upload`);
    }
  }

  bar.style.width = '100%';
  setTimeout(() => { els.progress.hidden = true; bar.style.width = '0'; }, 400);

  const sent = files.length - failed;
  if (sent > 0) toast(sent === 1 ? 'File shared' : `${sent} files shared`);
}

// ------------------------------------------------------------------ events

els.text.addEventListener('input', () => {
  updateTextMeta();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(push, SAVE_DEBOUNCE);   // one write per pause, not per keystroke
});
els.text.addEventListener('blur', push);

els.room.addEventListener('change', () => setRoom(els.room.value));

els.ttl.addEventListener('change', () => {
  const minutes = Number(els.ttl.value);
  fetch(`/api/room/${encodeURIComponent(room)}/ttl`, {
    method: 'POST',
    headers: writeHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ minutes, client: CLIENT }),
  })
    .then(async (res) => {
      if (res.status === 403) return downgrade();
      rememberToken(room, (await res.json()).token);
      toast(`This room clears after ${els.ttl.selectedOptions[0].text} idle`);
    })
    .catch(() => toast('Could not change the expiry'));
});

$('copy').onclick = () => copyText(els.text.value, 'Clipboard copied');
$('copyAddress').onclick = () => copyText(`http://${location.host}/${room}`, 'Address copied');

$('paste').onclick = async () => {
  if (!owner) return;
  try {
    els.text.value = await navigator.clipboard.readText();
    updateTextMeta();
    push();
    toast('Pasted');
  } catch {
    els.text.focus();
    toast('Paste with Ctrl+V — the browser blocks reading your clipboard');
  }
};

$('clear').onclick = () => {
  if (!owner) return;
  els.text.value = '';
  updateTextMeta();
  push();
};

for (const type of ['dragenter', 'dragover']) {
  els.drop.addEventListener(type, (e) => { e.preventDefault(); els.drop.classList.add('over'); });
}
for (const type of ['dragleave', 'drop']) {
  els.drop.addEventListener(type, () => els.drop.classList.remove('over'));
}
els.drop.addEventListener('drop', (e) => { e.preventDefault(); upload(e.dataTransfer.files); });

$('pick').onclick = () => els.file.click();
els.file.onchange = (e) => upload(e.target.files);

// Pasting a screenshot into the page uploads it as a file.
window.addEventListener('paste', (e) => {
  if (!owner || document.activeElement === els.text) return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); upload(files); }
});

let stored = null;
try { stored = localStorage.getItem('room'); } catch { /* private mode */ }
setRoom(decodeURIComponent(location.pathname.slice(1)) || stored);
updateTextMeta();

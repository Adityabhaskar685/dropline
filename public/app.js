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
  progressText: $('progressText'), progressBar: $('progressBar'),
  folder: $('folder'), limit: $('limit'),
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
let files = [];
let maxFile = Infinity;
let uploading = false;
// The write that is claiming this room, while its token is still on the way.
let claim = null;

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
  try { localStorage.setItem(tokenKey(name), value); } catch { /* private mode */ }
  if (name !== room) return;
  token = value;
  setMode(true);
}

/// Every write goes through here: it presents the owner token, keeps the one
/// issued by a first write, and drops to viewing when refused.
async function write(name, url, options) {
  // Two first writes at once would compete for the room and refuse each other.
  while (name === room && !token && claim) await claim.catch(() => {});

  const secret = name === room ? token : readToken(name);
  const request = (async () => {
    const res = await fetch(url, {
      ...options,
      headers: secret ? { ...options.headers, 'X-Dropline-Token': secret } : options.headers,
    });
    if (res.status === 403) {
      if (name === room) downgrade();
    } else {
      const body = await res.clone().json().catch(() => ({}));
      rememberToken(name, body.token);
    }
    return res;
  })();

  if (secret || name !== room) return request;
  claim = request;
  try {
    return await request;
  } finally {
    if (claim === request) claim = null;
  }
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
  renderFiles();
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
  claim = null;
  files = [];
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
    // token is the one that claimed it. Our own claim is announced here before
    // its response delivers the token, so a claim in flight counts as ours.
    files = snapshot.files || [];
    maxFile = snapshot.max_file;
    els.limit.textContent = `, up to ${formatSize(maxFile)} each`;
    setMode(!snapshot.claimed || Boolean(token || claim));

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
    renderFiles();
    primed = true;
  };
}

function push() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!owner) return;
  els.saveState.textContent = 'saving';
  write(room, `/api/room/${encodeURIComponent(room)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: els.text.value, client: CLIENT }),
  })
    .then((res) => {
      if (res.ok) els.saveState.textContent = 'saved';
      else els.saveState.textContent = res.status === 413 ? 'too long to save' : 'not saved';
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

function renderFiles() {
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
    share.setAttribute('aria-label', `Copy a link to ${file.name}`);
    share.innerHTML = LINK_GLYPH;
    share.onclick = () => copyText(fileUrl(file, previewable), 'File link copied');

    const remove = document.createElement('button');
    remove.className = 'quiet danger';
    remove.title = 'Remove from this room';
    remove.setAttribute('aria-label', `Remove ${file.name}`);
    remove.textContent = '✕';
    remove.onclick = () => {
      write(room, `/api/file/${encodeURIComponent(room)}/${file.id}`, { method: 'DELETE' })
        .then((res) => { if (res.ok) toast('File removed'); })
        .catch(() => toast('Could not remove the file'));
    };

    actions.append(share);
    if (owner) actions.append(remove);
    li.append(thumb, info, actions);
    els.files.append(li);
  }
}

function showProgress(label, fraction) {
  els.progress.hidden = false;
  els.progressText.textContent = label;
  els.progressBar.style.width = `${fraction * 100}%`;
}

const tooLarge = (name) => `${name} is over the ${formatSize(maxFile)} limit`;

/// Pack one folder into a File, or return null if it cannot be shared.
async function packFolder({ name, entries }) {
  const size = entries.reduce((n, { file }) => n + file.size, 0);
  if (size > maxFile) {
    toast(tooLarge(name));
    return null;
  }
  try {
    const blob = await zipFiles(entries, (done, total) =>
      showProgress(`Packing ${name}: ${done + 1} of ${total}`, done / total));
    return new File([blob], `${name}.zip`, { type: 'application/zip' });
  } catch {
    toast(`Could not read the folder ${name}`);
    return null;
  }
}

/// Share loose files plus folders, each folder as a single zip.
async function upload(list, folders = []) {
  const target = room;
  const jobs = [...list].map((file) => ({ file }));
  for (const folder of folders) jobs.push({ folder });
  if (!owner || !jobs.length) return;
  if (uploading) {
    toast('Wait for the current upload to finish');
    return;
  }

  uploading = true;
  let sent = 0;
  try {
    for (const [index, job] of jobs.entries()) {
      const file = job.file || await packFolder(job.folder);
      if (!file) continue;
      if (file.size > maxFile) {
        toast(tooLarge(file.name));
        continue;
      }

      const count = jobs.length > 1 ? ` (${index + 1} of ${jobs.length})` : '';
      showProgress(`Uploading ${file.name}${count}`, (index + 0.5) / jobs.length);
      try {
        const res = await write(target, `/api/upload/${encodeURIComponent(target)}`, {
          method: 'POST',
          headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'X-Filename': encodeURIComponent(file.name),
          },
          body: file,
        });
        if (res.status === 403) break;
        if (res.ok) sent += 1;
        else toast(res.status === 413 ? tooLarge(file.name) : `${file.name} failed to upload`);
      } catch {
        toast(`${file.name} failed to upload`);
      }
    }
  } finally {
    uploading = false;
    els.progress.hidden = true;
  }
  if (sent === jobs.length) toast(sent === 1 ? `${jobs[0].folder ? 'Folder' : 'File'} shared` : `${sent} items shared`);
}

/// Group [{ path, file }] by top-level folder.
function groupFolders(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const name = entry.path.split('/')[0];
    if (!groups.has(name)) groups.set(name, { name, entries: [] });
    groups.get(name).entries.push(entry);
  }
  return [...groups.values()];
}

/// List every file beneath a dropped directory.
async function walk(entry) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => { entry.file(resolve, reject); });
    return [{ path: entry.fullPath.replace(/^\//, ''), file }];
  }
  const reader = entry.createReader();
  const found = [];
  for (;;) {
    // readEntries returns results in batches until it returns an empty one.
    const batch = await new Promise((resolve, reject) => { reader.readEntries(resolve, reject); });
    if (!batch.length) return found;
    for (const child of batch) found.push(...await walk(child));
  }
}

async function uploadDropped(transfer) {
  // The transfer is emptied once this handler yields, so read it all up front.
  const files = [];
  const directories = [];
  for (const item of transfer.items) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) directories.push(entry);
    else files.push(item.getAsFile());
  }
  try {
    const found = (await Promise.all(directories.map(walk))).flat();
    if (directories.length && !found.length) toast('That folder is empty');
    await upload(files, groupFolders(found));
  } catch {
    toast('Could not read that folder');
  }
}

// ------------------------------------------------------------------ events

els.text.addEventListener('input', () => {
  updateTextMeta();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(push, SAVE_DEBOUNCE);   // one write per pause, not per keystroke
});
// Only flush a pending edit: merely leaving the box must not claim the room.
els.text.addEventListener('blur', () => { if (saveTimer) push(); });

els.room.addEventListener('change', () => setRoom(els.room.value));

els.ttl.addEventListener('change', () => {
  const minutes = Number(els.ttl.value);
  write(room, `/api/room/${encodeURIComponent(room)}/ttl`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ minutes, client: CLIENT }),
  })
    .then((res) => {
      if (res.ok) toast(`This room clears after ${els.ttl.selectedOptions[0].text} idle`);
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

// Files can be dropped anywhere. Dragged text is left alone, so it still lands in
// the clipboard box.
const hasFiles = (e) => [...e.dataTransfer.types].includes('Files');
for (const type of ['dragenter', 'dragover']) {
  window.addEventListener(type, (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    els.drop.classList.add('over');
  });
}
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) els.drop.classList.remove('over');
});
window.addEventListener('drop', (e) => {
  els.drop.classList.remove('over');
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (owner) uploadDropped(e.dataTransfer);
});

$('pick').onclick = () => els.file.click();
// Clearing the input afterwards lets the same choice be made twice in a row.
els.file.onchange = () => { upload([...els.file.files]); els.file.value = ''; };

$('pickFolder').hidden = !('webkitdirectory' in els.folder);
$('pickFolder').onclick = () => els.folder.click();
els.folder.onchange = () => {
  const picked = [...els.folder.files];
  els.folder.value = '';
  if (!picked.length) { toast('That folder is empty'); return; }
  // Browsers without real folder support hand back plain files with no path.
  const inFolder = picked.filter((file) => file.webkitRelativePath);
  upload(
    picked.filter((file) => !file.webkitRelativePath),
    groupFolders(inFolder.map((file) => ({ path: file.webkitRelativePath, file }))),
  );
};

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

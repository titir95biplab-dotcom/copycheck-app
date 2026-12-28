/**
 * CopyCheck — systematic Google Drive order system (Apps Script)
 *
 * Deploy in the MagicPPT Google account (magicppt123@gmail.com):
 *  1. script.google.com -> open project "CopyCheck Drive Upload" -> paste this file
 *  2. Deploy -> Manage deployments -> edit -> New version -> Deploy
 *     (same /exec URL stays valid; Execute as: Me, Who has access: Anyone)
 *
 * Order structure created per order:
 *   CopyCheck/<Teacher>/<YYYY-MM-DD>/<Subject>_<Class>_<OrderID>/
 *     01_Question_and_Solution/   question PDF now, AI solution PDF later
 *     02_Raw_Copies/              student raw copies, auto-renamed
 *     03_Checked_Copies/          AI/admin drops checked copies here
 *     CHECKED_COPY_NAMES.md       exact desired checked-copy filenames
 *     (a copy of the MD also lives inside 03_Checked_Copies/)
 *
 * Deterministic filenames (identical logic in index.html — keep in sync):
 *   <Teacher>_<Class>_<Subject>_<Date>_<OrderID>_Question.pdf
 *   <Teacher>_<Class>_<Subject>_<Date>_<OrderID>_Solution.pdf
 *   <Teacher>_<Class>_<Subject>_<Date>_<OrderID>_001_Raw.pdf
 *   <Teacher>_<Class>_<Subject>_<Date>_<OrderID>_001_Checked.pdf
 *
 * POST JSON actions:
 *   {action:'createOrder', meta}                 -> folders + manifest
 *   {action:'upload', meta, kind, index, base64} -> kind: question|solution|raw
 *   {action:'listChecked', checkedFolderId|meta} -> files in checked folder
 *   {action:'listOrder', meta}                   -> folders + files per folder
 *   legacy {userName,date,type,filename,base64}  -> old behaviour, still works
 */
const ROOT_FOLDER_ID = '1bSdFlm9x5BGUnZX-09Ka1VSvefYGU-zH';
const F_QUESTION = '01_Question_and_Solution';
const F_RAW = '02_Raw_Copies';
const F_CHECKED = '03_Checked_Copies';
const MANIFEST_NAME = 'CHECKED_COPY_NAMES.md';

function doPost(e) {
  try {
    const d = JSON.parse(e.postData.contents);
    if (d.action === 'createOrder') return json(createOrder(d.meta || {}));
    if (d.action === 'upload') return json(uploadFile(d));
    if (d.action === 'listChecked') return json(listChecked(d));
    if (d.action === 'listOrder') return json(listOrder(d.meta || {}));
    return json(legacyUpload(d)); // backward compatibility: old payload, no action
  } catch (err) {
    return json({ ok: false, error: String(err && err.message || err) });
  }
}

/* ---------- deterministic naming (MUST match index.html) ---------- */
function namePart(s) {
  s = String(s == null ? '' : s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  s = s.replace(/&/g, ' and ').replace(/[^A-Za-z0-9]+/g, '_').replace(/_+/g, '_')
       .replace(/^_+|_+$/g, '');
  return (s || 'Unnamed').slice(0, 40).replace(/_+$/g, '') || 'Unnamed';
}
function orderMeta(m) {
  return {
    teacherName: String(m.teacherName || m.userName || 'Teacher'),
    teacherEmail: String(m.teacherEmail || ''),
    subject: String(m.subject || 'Subject'),
    cls: String(m.cls || m.className || 'Class'),
    date: /^\d{4}-\d{2}-\d{2}$/.test(m.date || '') ? m.date : Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd'),
    orderId: String(m.orderId || 'CC-ORDER'),
    copiesCount: Math.max(0, parseInt(m.copiesCount, 10) || 0)
  };
}
function baseName(m) {
  return [namePart(m.teacherName), namePart(m.cls), namePart(m.subject), m.date, namePart(m.orderId)].join('_');
}
function pad3(n) { return ('00' + n).slice(-3); }
function fileNames(m) {
  const b = baseName(m), raw = [], checked = [];
  for (let i = 1; i <= m.copiesCount; i++) {
    raw.push(b + '_' + pad3(i) + '_Raw.pdf');
    checked.push(b + '_' + pad3(i) + '_Checked.pdf');
  }
  return { base: b, question: b + '_Question.pdf', solution: b + '_Solution.pdf', raw: raw, checked: checked };
}
function orderFolderName(m) { return [namePart(m.subject), namePart(m.cls), namePart(m.orderId)].join('_'); }

function buildManifest(m) {
  const n = fileNames(m), L = [];
  L.push('# CopyCheck — Checked Copy Names');
  L.push('');
  L.push('Order: ' + m.orderId);
  L.push('Teacher: ' + m.teacherName + (m.teacherEmail ? ' <' + m.teacherEmail + '>' : ''));
  L.push('Class: ' + m.cls);
  L.push('Subject: ' + m.subject);
  L.push('Date: ' + m.date);
  L.push('Total copies: ' + m.copiesCount);
  L.push('');
  L.push('## Folders');
  L.push('- `01_Question_and_Solution/` — question paper now; save the AI solution here as the Solution filename below.');
  L.push('- `02_Raw_Copies/` — raw student copies (already renamed by the app).');
  L.push('- `03_Checked_Copies/` — save every checked copy here with EXACTLY the Checked filename below.');
  L.push('');
  L.push('## Question and solution');
  L.push('- Question: `' + n.question + '`');
  L.push('- Solution: `' + n.solution + '`');
  L.push('');
  L.push('## Raw copy -> Checked copy (use these exact names)');
  L.push('');
  L.push('| # | Raw copy (in 02_Raw_Copies) | Checked copy (save in 03_Checked_Copies) |');
  L.push('|---|---|---|');
  for (let i = 0; i < m.copiesCount; i++) {
    L.push('| ' + (i + 1) + ' | `' + n.raw[i] + '` | `' + n.checked[i] + '` |');
  }
  L.push('');
  L.push('The CopyCheck app matches checked copies by these exact filenames and');
  L.push('automatically shows them to the teacher as Checked with view/download.');
  L.push('Do not rename, add spaces, or change the number — a different name will not be fetched.');
  L.push('');
  return L.join('\n');
}

/* ---------- folder helpers ---------- */
function getOrCreate(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}
function findChild(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : null;
}
function orderFolders(m, create) {
  const root = DriveApp.getFolderById(ROOT_FOLDER_ID);
  const teacherF = create ? getOrCreate(root, namePart(m.teacherName)) : findChild(root, namePart(m.teacherName));
  if (!teacherF) return null;
  const dateF = create ? getOrCreate(teacherF, m.date) : findChild(teacherF, m.date);
  if (!dateF) return null;
  const orderF = create ? getOrCreate(dateF, orderFolderName(m)) : findChild(dateF, orderFolderName(m));
  if (!orderF) return null;
  const qF = create ? getOrCreate(orderF, F_QUESTION) : findChild(orderF, F_QUESTION);
  const rawF = create ? getOrCreate(orderF, F_RAW) : findChild(orderF, F_RAW);
  const checkedF = create ? getOrCreate(orderF, F_CHECKED) : findChild(orderF, F_CHECKED);
  return { root: root, teacher: teacherF, date: dateF, order: orderF, question: qF, raw: rawF, checked: checkedF };
}
function folderInfo(f) { return f ? { id: f.getId(), name: f.getName(), url: f.getUrl() } : null; }
function replaceFile(folder, name, blob) {
  const it = folder.getFilesByName(name);
  while (it.hasNext()) it.next().setTrashed(true); // idempotent re-upload
  const file = folder.createFile(blob.setName(name));
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
  return file;
}
function writeManifest(m, folders) {
  const text = buildManifest(m);
  [folders.order, folders.checked].forEach(function (f) {
    if (f) replaceFile(f, MANIFEST_NAME, Utilities.newBlob(text, 'text/markdown', MANIFEST_NAME));
  });
  return text;
}

/* ---------- actions ---------- */
function createOrder(rawMeta) {
  const m = orderMeta(rawMeta);
  const f = orderFolders(m, true);
  const manifest = writeManifest(m, f);
  return {
    ok: true, meta: m, names: fileNames(m), manifestName: MANIFEST_NAME, manifest: manifest,
    orderFolder: folderInfo(f.order), questionFolder: folderInfo(f.question),
    rawFolder: folderInfo(f.raw), checkedFolder: folderInfo(f.checked)
  };
}
function uploadFile(d) {
  const m = orderMeta(d.meta || {});
  const f = orderFolders(m, true);
  writeManifest(m, f); // keep manifest present/current even if createOrder was skipped
  const names = fileNames(m);
  let folder, name;
  if (d.kind === 'question') { folder = f.question; name = names.question; }
  else if (d.kind === 'solution') { folder = f.question; name = names.solution; }
  else if (d.kind === 'raw') {
    const idx = parseInt(d.index, 10);
    if (!(idx >= 1)) throw new Error('raw upload needs index starting at 1');
    folder = f.raw; name = baseName(m) + '_' + pad3(idx) + '_Raw.pdf';
  } else throw new Error('unknown upload kind: ' + d.kind);
  if (!d.base64) throw new Error('missing file data');
  const blob = Utilities.newBlob(Utilities.base64Decode(d.base64), d.mimeType || 'application/pdf', name);
  const file = replaceFile(folder, name, blob);
  return {
    ok: true, fileId: file.getId(), fileName: name, fileUrl: file.getUrl(),
    folderUrl: folder.getUrl(),
    orderFolder: folderInfo(f.order), questionFolder: folderInfo(f.question),
    rawFolder: folderInfo(f.raw), checkedFolder: folderInfo(f.checked), names: names
  };
}
function listFiles(folder) {
  const out = []; if (!folder) return out;
  const it = folder.getFiles();
  while (it.hasNext()) {
    const file = it.next();
    out.push({ name: file.getName(), id: file.getId(), url: file.getUrl(),
               mimeType: file.getMimeType(), updatedAt: file.getLastUpdated().toISOString() });
  }
  out.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  return out;
}
function listChecked(d) {
  let folder = null;
  if (d.checkedFolderId) { try { folder = DriveApp.getFolderById(d.checkedFolderId); } catch (e) { folder = null; } }
  if (!folder && d.meta) { const f = orderFolders(orderMeta(d.meta), false); folder = f && f.checked; }
  const files = listFiles(folder).filter(function (x) { return x.name !== MANIFEST_NAME; });
  return { ok: true, checkedFolder: folderInfo(folder), files: files };
}
function listOrder(rawMeta) {
  const m = orderMeta(rawMeta), f = orderFolders(m, false);
  if (!f) return { ok: true, exists: false, meta: m, names: fileNames(m) };
  return {
    ok: true, exists: true, meta: m, names: fileNames(m),
    orderFolder: folderInfo(f.order), questionFolder: folderInfo(f.question),
    rawFolder: folderInfo(f.raw), checkedFolder: folderInfo(f.checked),
    questionFiles: listFiles(f.question), rawFiles: listFiles(f.raw),
    checkedFiles: listFiles(f.checked).filter(function (x) { return x.name !== MANIFEST_NAME; })
  };
}

/* ---------- legacy payload (old app versions) ---------- */
function legacyUpload(d) {
  const root = DriveApp.getFolderById(ROOT_FOLDER_ID);
  const userF = getOrCreate(root, sanitize(d.userName));
  const dateF = getOrCreate(userF, sanitize(d.date));
  const typeF = getOrCreate(dateF, sanitize(d.type)); // Question | Copy
  const checkedF = getOrCreate(dateF, 'Checked Copy');
  const blob = Utilities.newBlob(Utilities.base64Decode(d.base64),
    d.mimeType || 'application/pdf', sanitize(d.filename));
  const file = typeF.createFile(blob);
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
  return { ok: true, fileUrl: file.getUrl(), folderUrl: typeF.getUrl(), checkedFolderUrl: checkedF.getUrl() };
}
function sanitize(s) { return String(s || 'unnamed').replace(/[\\/:*?"<>|]/g, '-').slice(0, 120); }
function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o))
    .setMimeType(ContentService.MimeType.JSON);
}

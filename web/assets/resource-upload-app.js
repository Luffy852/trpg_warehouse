// S2 辅助资源上传页逻辑（独立产物 web/vendor/resource-upload.js）。
// 只写 resource/ 前缀；走 /api/resource/upload（Access 保护）；分批、可重传。
// 【清单自动生成】从所选条目 JSON 的 _index_meta 重建清单，status 从线上继承；
// 【资产按上传动作判定】选中的 cover.png / art-N.png 按同目录 slug 关联到条目，
//   R2 key 由 JSON 的 id/system 推导，并写入清单条目的 assets 字段（前端据此决定是否显示封面/美术入口）。
// 条目 JSON 本身不带 art 引用（源侧口径），这里只读不写。
import { escapeHtml } from '../../shared/web-utils.js';

const $ = (id) => document.getElementById(id);
const BATCH_BYTES = 4 * 1024 * 1024; // 单批原始字节上限；base64 后约 5.3MB
const SYSTEM_DIR = { 'dnd-5e': 'dnd', dnd: 'dnd', coc: 'coc', dh: 'dh', fu: 'fu', other: 'other' };
const GROUPS = ['装备与道具', '消耗品', '状态与效应', 'NPC与伙伴', '机制与随机表'];

let rawFiles = []; // 累计选择/拖入的原始文件，支持多次添加与多文件夹
let selected = []; // [{ key, file, meta, doc }] 条目 JSON
let assets = [];   // [{ key, file, id }] 图片（cover / art-N）

// 拖拽进来的 File 没有 webkitRelativePath，这里按拖入的目录树补一份。
function relPathOf(file) {
  return String(file.webkitRelativePath || file.__rel || file.name || '');
}
function markRel(file, rel) {
  try { Object.defineProperty(file, '__rel', { value: rel, configurable: true }); } catch { /* 只读对象忽略 */ }
  return file;
}
function fileKey(file) {
  return `${relPathOf(file)}|${file.name}|${file.size}|${file.lastModified || 0}`;
}

// 递归读拖拽目录项；浏览器目录 API 一次只返回一批，必须读到空批为止。
function walkEntry(entry, prefix, out) {
  const path = prefix ? `${prefix}/${entry.name}` : entry.name;
  if (entry.isFile) {
    return new Promise((resolve, reject) => {
      entry.file((file) => { out.push(markRel(file, path)); resolve(); }, reject);
    });
  }
  if (!entry.isDirectory) return Promise.resolve();
  const reader = entry.createReader();
  const next = () => new Promise((resolve, reject) => {
    reader.readEntries(async (batch) => {
      if (!batch.length) return resolve();
      for (const child of batch) await walkEntry(child, path, out);
      await next();
      resolve();
    }, reject);
  });
  return next();
}

async function filesFromDrop(dt) {
  const out = [];
  for (const item of Array.from(dt.items || [])) {
    const entry = item.webkitGetAsEntry && item.webkitGetAsEntry();
    if (entry) await walkEntry(entry, '', out);
    else {
      const file = item.getAsFile && item.getAsFile();
      if (file) out.push(markRel(file, file.name));
    }
  }
  // 兜底：有的浏览器一次拖多个文件夹时，items 只暴露第一个目录项；
  // dt.files 仍带着全部文件，用它补齐，避免「只添加成功第一篇」。
  const seen = new Set(out.map((f) => `${f.name}|${f.size}|${f.lastModified || 0}`));
  for (const file of Array.from(dt.files || [])) {
    const k = `${file.name}|${file.size}|${file.lastModified || 0}`;
    if (!seen.has(k)) out.push(markRel(file, file.webkitRelativePath || file.name));
  }
  return out;
}

function systemDir(system) {
  return SYSTEM_DIR[String(system || '').toLowerCase()] || 'other';
}

// 从 JSON 内容推导 R2 key，与文件名/目录结构无关（本地就地放在 <slug>/<slug>.json）。
function keyOf(doc) {
  return `resource/${systemDir(doc.system)}/${String(doc.id)}.json`;
}
function coverKeyOf(doc) {
  return `resource/${systemDir(doc.system)}/covers/${String(doc.id)}.png`;
}
function artKeyOf(doc, n) {
  return `resource/${systemDir(doc.system)}/art/${String(doc.id)}/art-${n}.png`;
}

// 条目 JSON 与图片：排除 index.json、_work/、superseded/ 等非交付物。
// 图片只认 cover.png 与 art-N.png（源侧现行命名），其它 png 忽略。
function isCandidate(file) {
  const rel = relPathOf(file);
  if (rel.indexOf('_work') >= 0 || rel.indexOf('superseded') >= 0) return false;
  if (/\.json$/i.test(file.name)) return file.name !== 'index.json';
  return /^cover\.png$/i.test(file.name) || /^art-\d+\.png$/i.test(file.name);
}

// 从 webkitRelativePath 取「条目根目录」，用于把图片关联到同一篇 JSON。
// 支持三种选法：
//   ① 选 entries/ 目录：entries/<slug>/... → entries/<slug>
//   ② 直接选单篇条目文件夹：<slug>/... → <slug>   ← 实测用户常用选法
//   ③ 散选文件（无相对路径）：''，全部视为同一虚拟根
function entryDirOf(file) {
  const parts = relPathOf(file).split('/').filter(Boolean);
  parts.pop(); // 去掉文件名
  const i = parts.findIndex((p) => p.toLowerCase() === 'entries');
  if (i >= 0) return parts.slice(0, i + 2).join('/');
  return parts[0] || '';
}

// 图片所在目录是否属于该 JSON 的条目根；长根优先，避免同名前缀误挂。
function belongsToDir(dir, root) {
  if (dir === root) return true;
  if (!root) return !dir;
  return dir.startsWith(`${root}/`);
}

function renderSelection() {
  const list = $('selList');
  const rows = [
    ...selected.map((s) => `<div class="file-row"><code>${escapeHtml(s.key)}</code><span>${(s.file.size / 1024).toFixed(1)} KB</span></div>`),
    ...assets.map((a) => `<div class="file-row"><code>${escapeHtml(a.key)}</code><span>${(a.file.size / 1024).toFixed(1)} KB</span></div>`),
  ];
  list.innerHTML = rows.join('');
  const bytes = [...selected, ...assets].reduce((n, s) => n + s.file.size, 0);
  const coverN = assets.filter((a) => /\/covers\//.test(a.key)).length;
  const artN = assets.filter((a) => /\/art\//.test(a.key)).length;
  $('selInfo').textContent = selected.length
    ? `已选 ${selected.length} 个条目 JSON / ${coverN} 张封面 / ${artN} 张美术，共 ${(bytes / 1024 / 1024).toFixed(2)} MB；清单将由本页自动生成（status 继承线上，资产入口按实际上传判定）`
    : '尚未选择。';
  $('uploadBtn').disabled = selected.length === 0;
  $('clearBtn').disabled = selected.length === 0 && assets.length === 0;
}

function readText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsText(file);
  });
}

function toBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

function b64FromBytes(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function parseFiles() {
  const files = rawFiles.filter(isCandidate);
  const parsed = [];
  const imgs = [];
  const bad = [];
  for (const file of files) {
    if (!/\.json$/i.test(file.name)) continue;
    try {
      const doc = JSON.parse(await readText(file));
      const meta = doc._index_meta;
      if (!doc.id || !meta || !meta.group || !GROUPS.includes(meta.group)) {
        bad.push(file);
        continue;
      }
      // 无目录信息的散选 JSON 用自身 id 当虚拟根，避免多篇挤在同一根下互相抢图片。
      parsed.push({ key: keyOf(doc), file, meta, doc, dir: entryDirOf(file) || String(doc.id) });
    } catch {
      bad.push(file);
    }
  }
  // 图片按「条目根目录」关联到已解析的 JSON；长根优先，兼容直接选单篇文件夹。
  const parents = parsed.slice().sort((a, b) => b.dir.length - a.dir.length);
  for (const file of files) {
    if (/\.json$/i.test(file.name)) continue;
    const dir = entryDirOf(file);
    // 平铺散选的图片没有目录信息：只有一篇时挂它；多篇时宁可跳过，也不静默挂错条目。
    const parent = !relPathOf(file).includes('/')
      ? (parsed.length === 1 ? parsed[0] : null)
      : parents.find((p) => belongsToDir(dir, p.dir));
    if (!parent) { bad.push(file); continue; }
    const doc = parent.doc;
    if (/^cover\.png$/i.test(file.name)) {
      imgs.push({ key: coverKeyOf(doc), file, id: doc.id, kind: 'cover' });
    } else {
      const m = file.name.match(/^art-(\d+)\.png$/i);
      if (m) imgs.push({ key: artKeyOf(doc, Number(m[1])), file, id: doc.id, kind: 'art', n: Number(m[1]) });
    }
  }
  selected = parsed;
  assets = imgs;
  renderSelection();
  // 把「浏览器实际交出多少 / 认出几篇 / 跳过什么」直接写在页面上，便于一眼判断是浏览器没给全还是文件不合规。
  const names = bad.slice(0, 6).map((x) => relPathOf(x) || x.name).join('、');
  $('statusLine').textContent = bad.length
    ? `本次 ${files.length} 个候选文件：认出 ${parsed.length} 篇、图片 ${imgs.length} 张；跳过 ${bad.length} 个（${names}${bad.length > 6 ? ' 等' : ''}）。`
    : `本次 ${files.length} 个候选文件全部认出：${parsed.length} 篇、图片 ${imgs.length} 张。`;
}

// 可靠的多文件夹入口：浏览器原生「一次选多个文件夹」，不受拖拽目录项差异影响。
async function walkHandle(handle, prefix, out) {
  const path = prefix ? `${prefix}/${handle.name}` : handle.name;
  if (handle.kind === 'file') {
    const file = await handle.getFile();
    out.push(markRel(file, path));
    return;
  }
  for await (const child of handle.values()) await walkHandle(child, path, out);
}

async function pickDirs() {
  if (!window.showDirectoryPicker) {
    $('statusLine').textContent = '当前浏览器不支持一次多选文件夹，请用上面的选择框分几次添加。';
    return;
  }
  try {
    const picked = await window.showDirectoryPicker({ multiple: true });
    const handles = Array.isArray(picked) ? picked : [picked];
    const out = [];
    for (const h of handles) await walkHandle(h, '', out);
    $('statusLine').textContent = `已从 ${handles.length} 个文件夹读取文件…`;
    await ingestFiles(out);
  } catch (err) {
    if (err && err.name !== 'AbortError') $('statusLine').textContent = `读取文件夹失败：${err.message}`;
  }
}

if ($('multiDirBtn')) $('multiDirBtn').addEventListener('click', pickDirs);

// 累加而非覆盖：可以多次「继续添加文件夹」，也可以一次拖入多个文件夹。
async function ingestFiles(newFiles) {
  const seen = new Set();
  rawFiles = [...rawFiles, ...newFiles].filter((f) => {
    const k = fileKey(f);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  $('statusLine').textContent = `已加入 ${newFiles.length} 个文件，当前共 ${rawFiles.length} 个原始文件。`;
  await parseFiles();
}

$('resDir').addEventListener('change', async (event) => {
  await ingestFiles(Array.from(event.target.files || []));
  event.target.value = ''; // 允许再次选同一个文件夹做增量添加
});

const dropZone = $('dropZone');
if (dropZone) {
  for (const ev of ['dragenter', 'dragover']) {
    dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.add('is-over'); });
  }
  for (const ev of ['dragleave', 'drop']) {
    dropZone.addEventListener(ev, (e) => { e.preventDefault(); dropZone.classList.remove('is-over'); });
  }
  dropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropZone.classList.remove('is-over');
    await ingestFiles(await filesFromDrop(e.dataTransfer));
  });
  dropZone.addEventListener('click', () => $('resDir').click());
  dropZone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('resDir').click(); }
  });
}

$('clearBtn').addEventListener('click', () => {
  rawFiles = [];
  selected = [];
  assets = [];
  $('resDir').value = '';
  $('log').textContent = '';
  $('statusLine').textContent = '等待选择文件。';
  renderSelection();
});

// 读线上清单全文（首次上传读不到 → 空清单）。
// 以线上条目为底合并本次所选，避免「只传 1 篇就把线上清单替换成 1 条」。
async function readOnlineManifest() {
  try {
    const res = await fetch('/api/resource/index', { cache: 'no-store' });
    if (!res.ok) return { entries: [] };
    const data = await res.json();
    return data.manifest && Array.isArray(data.manifest.entries) ? data.manifest : { entries: [] };
  } catch {
    return { entries: [] };
  }
}

// 从所选 JSON 重建清单：线上条目为底，本次条目覆盖/追加；status 继承线上，新条目 draft。
// assets 由本次实际上传的图片决定：cover key + art key 列表；未传图片则不带 assets（入口不创建）。
async function buildManifest() {
  const online = await readOnlineManifest();
  const byId = new Map(online.entries.filter((e) => e && e.id).map((e) => [e.id, e]));
  const assetsById = new Map();
  const assetBytesById = new Map();
  for (const a of assets) {
    if (!assetsById.has(a.id)) assetsById.set(a.id, { cover: '', art: [] });
    const rec = assetsById.get(a.id);
    if (a.kind === 'cover') rec.cover = a.key;
    else rec.art.push({ key: a.key, n: a.n });
    assetBytesById.set(a.id, (assetBytesById.get(a.id) || 0) + a.file.size);
  }
  for (const rec of assetsById.values()) rec.art.sort((a, b) => a.n - b.n);
  const incoming = selected.map((s) => {
    const m = s.meta;
    const d = s.doc;
    const a = assetsById.get(d.id);
    const prior = byId.get(d.id);
    // 本次没传图片时沿用线上的图片体积；校准后 manifest 会带 asset_bytes 逐条对齐。
    const assetBytes = assetBytesById.get(d.id)
      ?? (prior && Number.isSafeInteger(prior.asset_bytes) ? prior.asset_bytes : 0);
    const row = {
      id: d.id,
      title_zh: d.title_zh || '',
      title_en: d.title_en || '',
      summary: d.summary || '',
      aliases: Array.isArray(d.aliases) ? d.aliases : [],
      category: d.category || '',
      group: m.group,
      series: d.series || '',
      volume: d.volume || 1,
      system: d.system || '',
      tags: Array.isArray(d.tags) ? d.tags : [],
      json: s.key,
      entries: m.entries || 0,
      tables: m.tables || 0,
      table_rows: m.table_rows || 0,
      bytes: s.file.size + assetBytes,
      asset_bytes: assetBytes,
      publisher: m.publisher || '',
      copyright: m.copyright || '',
      status: prior ? prior.status : 'draft',
    };
    // 入口判定：本次传了图片就按本次写入；没传就继承线上，避免重传 JSON 把封面/美术抹掉。
    if (a) {
      row.assets = {};
      if (a.cover) row.assets.cover = a.cover;
      if (a.art.length) row.assets.art = a.art.map((x) => x.key);
    } else if (prior && prior.assets) {
      row.assets = prior.assets;
    }
    return row;
  });
  // 线上为底，本次覆盖/追加（保留未重新上传的条目，避免增量把清单洗掉）。
  for (const e of incoming) byId.set(e.id, e);
  const entries = [...byId.values()];
  entries.sort((a, b) => (a.group < b.group ? -1 : a.group > b.group ? 1 : 0)
    || String(a.series).localeCompare(String(b.series))
    || Number(a.volume || 1) - Number(b.volume || 1)
    || String(a.id).localeCompare(String(b.id)));
  const byGroup = {};
  for (const e of entries) byGroup[e.group] = (byGroup[e.group] || 0) + 1;
  const manifest = {
    schema_version: 2,
    kind: 's2-resource-index',
    system_dirs: [...new Set(entries.map((e) => e.json.split('/')[1]))].sort(),
    counts: {
      items: entries.length,
      entries: entries.reduce((n, e) => n + e.entries, 0),
      tables: entries.reduce((n, e) => n + e.tables, 0),
      table_rows: entries.reduce((n, e) => n + e.table_rows, 0),
      by_group: byGroup,
    },
    total_bytes: entries.reduce((n, e) => n + e.bytes, 0),
    budget_bytes: 2 * 1024 * 1024 * 1024,
    entries,
  };
  // 「上次校准」属于仓库事实，不随条目重建而清零。
  if (online.calibration) manifest.calibration = online.calibration;
  return manifest;
}

function batches(items) {
  // 清单对象放最后，确保条目先落、清单最后替换（fail-closed 方向）。
  const ordered = [...items.filter((x) => !x.isManifest), ...items.filter((x) => x.isManifest)];
  const out = [];
  let cur = [];
  let bytes = 0;
  for (const it of ordered) {
    if (cur.length && bytes + it.bytes > BATCH_BYTES) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(it);
    bytes += it.bytes;
  }
  if (cur.length) out.push(cur);
  return out;
}

async function postUpload(objects) {
  const res = await fetch('/api/resource/upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ objects }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.code = data.code;
    err.detail = data;
    throw err;
  }
  return data;
}

$('uploadBtn').addEventListener('click', async () => {
  if (!selected.length) return;
  $('uploadBtn').disabled = true;
  try {
    $('statusLine').textContent = '正在重建清单（继承线上 status）…';
    const manifest = await buildManifest();
    const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
    const items = [
      ...selected.map((s) => ({ key: s.key, file: s.file, bytes: s.file.size, isManifest: false })),
      ...assets.map((a) => ({ key: a.key, file: a.file, bytes: a.file.size, isManifest: false })),
    ];
    items.push({ key: 'resource/index.json', bytes: manifestBytes.length, isManifest: true });

    const bs = batches(items);
    $('progress').max = bs.length;
    $('progress').value = 0;
    $('log').textContent = '';
    const log = (line) => { $('log').textContent += `${line}\n`; };
    let written = 0;
    for (let i = 0; i < bs.length; i += 1) {
      $('statusLine').textContent = `正在上传第 ${i + 1}/${bs.length} 批（${bs[i].length} 个对象）…`;
      const objects = [];
      for (const it of bs[i]) {
        if (it.isManifest) {
          objects.push({ key: it.key, data: b64FromBytes(manifestBytes) });
        } else {
          objects.push({ key: it.key, data: await toBase64(it.file) });
        }
      }
      const result = await postUpload(objects);
      written += result.written || 0;
      log(`批次 ${i + 1}/${bs.length}：写入 ${result.written} 个对象${result.manifestMode ? `（清单：${result.manifestMode}）` : ''}`);
      $('progress').value = i + 1;
    }
    $('statusLine').textContent = `上传完成：写入 ${written} 个对象，清单已自动生成（${manifest.entries.length} 条，status 继承线上）。请到管理台逐条上架新条目。`;
  } catch (err) {
    $('statusLine').textContent = `上传失败：${err.message}（${err.code || '无错误码'}）。可修正后重试。`;
    $('log').textContent += `失败：${JSON.stringify(err.detail || { error: err.message })}\n`;
  } finally {
    $('uploadBtn').disabled = false;
  }
});

renderSelection();

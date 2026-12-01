// S2 辅助资源子系统 · 清单账本与校验（唯一口径出处）
// 边界（v12 §0.2 双账本模型）：
//  - S2 索引真值＝resource/index.json（无 D1），条目字节记在清单 entries[].bytes。
//  - 2GB 自限账本闸门：写口 O(1) 读清单 + incoming，超 2GB 即 413 拒绝、不写清单。
//  - fail-closed：清单读不到 / bytes 不可信 / 配置不可信 → 拒绝，绝不「算了放行」。
//  - 零定时遍历：本文件没有任何 list() / cron / alarm；不翻 R2 桶。
//  - 前缀隔离：只认 resource/ 前缀，不碰 modules/；两账本不串。
import {
  RESOURCE_KEY_PREFIX,
  RESOURCE_INDEX_KEY,
  buildResourceEntryKey,
  buildResourceCoverKey,
} from './paths.js';

export const RESOURCE_BUDGET_GB = 2;
export const RESOURCE_BUDGET_BYTES = RESOURCE_BUDGET_GB * 1024 * 1024 * 1024;

// system 二级目录白名单。新增规则只加映射项，不改目录结构。
export const RESOURCE_SYSTEM_DIRS = Object.freeze({
  'dnd-5e': 'dnd',
  dnd: 'dnd',
  coc: 'coc',
  dh: 'dh',
  fu: 'fu',
  other: 'other',
});

export function resourceSystemDir(system) {
  return RESOURCE_SYSTEM_DIRS[String(system ?? '').toLowerCase()] ?? null;
}

// 所有要写进 S2 的 key 必须落在 resource/ 前缀内，路径无 .. / 双斜杠 / 反斜杠。
// allowIndex：上传页需要整包传 resource/index.json（清单本身），放行这一个 key；
//            删除入口传 false，防止把清单当普通条目删掉。
export function isSafeResourceKey(key, allowIndex = true) {
  const s = String(key ?? '');
  if (!s.startsWith(RESOURCE_KEY_PREFIX)) return false;
  if (s === RESOURCE_INDEX_KEY && !allowIndex) return false;
  if (s.includes('\\') || s.includes('\0') || s.includes('..')) return false;
  if (/\/\//.test(s) || s.endsWith('/')) return false;
  return s.length > RESOURCE_KEY_PREFIX.length;
}

// 校验清单形状：必须是对象、entries 是数组、每条 bytes 为有限非负整数。
// 任一不可信 → 返回 false（fail-closed 由调用方转成拒绝）。
export function isValidManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return false;
  if (!Array.isArray(manifest.entries)) return false;
  for (const e of manifest.entries) {
    if (!e || typeof e !== 'object') return false;
    if (typeof e.id !== 'string' || !e.id) return false;
    if (!Number.isSafeInteger(e.bytes) || e.bytes < 0) return false;
    if (e.status !== 'draft' && e.status !== 'published') return false;
  }
  return true;
}

// 账本聚合：清单总额来自 entries[].bytes（条目 JSON + 封面 WebP 之和）。
// 拿不到可信清单 → 返回 +Infinity（调用方一律拒绝，fail-closed）。
export function manifestBytes(manifest) {
  if (!isValidManifest(manifest)) return Number.POSITIVE_INFINITY;
  return manifest.entries.reduce((sum, e) => sum + e.bytes, 0);
}

// 存量清单（可能不存在）+ 本次 incoming 之和。incoming 非有限非负 → +Infinity。
export function projectedResourceBytes(manifest, incomingBytes) {
  if (!Number.isFinite(incomingBytes) || incomingBytes < 0) {
    return Number.POSITIVE_INFINITY;
  }
  return manifestBytes(manifest) + incomingBytes;
}

// 2GB 闸门：账本超预算、配置不可信、数字不可信 → true（拒）。
export function exceedsResourceCap(projectedBytes, budgetBytes = RESOURCE_BUDGET_BYTES) {
  if (!Number.isFinite(budgetBytes) || budgetBytes <= 0) return true;
  if (!Number.isFinite(projectedBytes) || projectedBytes < 0) return true;
  return projectedBytes > budgetBytes;
}

// 单对象体积上限：S2 单条 <1KB、封面 600px q78 ≈88KB；8MB 是宽松保护，不是 S1 的 50MB 闸门。
export const RESOURCE_MAX_OBJECT_BYTES = 8 * 1024 * 1024;

export function validateResourceObject(obj) {
  if (!obj || typeof obj !== 'object') return '对象形状不对';
  if (!isSafeResourceKey(obj.key)) return 'key 不在 resource/ 安全前缀内';
  if (!Number.isSafeInteger(obj.bytes) || obj.bytes < 0) return 'bytes 不可信';
  if (obj.bytes > RESOURCE_MAX_OBJECT_BYTES) return '单对象超过 8MB 保护上限';
  return null;
}

// 人工校准时用到的「清单里登记过的 key」唯一口径：只认 resource/ 前缀。
//  galleries / covers / art 都从 entries 里取，不自己拼路径、不碰 modules/。
export function resourceExpectedKeys(manifest) {
  const out = new Set([RESOURCE_INDEX_KEY]);
  for (const e of (Array.isArray(manifest?.entries) ? manifest.entries : [])) {
    if (typeof e?.json === 'string') out.add(e.json);
    if (typeof e?.cover === 'string') out.add(e.cover); // 历史字段
    const a = e?.assets;
    if (typeof a?.cover === 'string') out.add(a.cover);
    for (const k of (Array.isArray(a?.art) ? a.art : [])) if (typeof k === 'string') out.add(k);
    for (const k of (Array.isArray(e?.keys) ? e.keys : [])) if (typeof k === 'string') out.add(k);
  }
  return [...out].filter((k) => isSafeResourceKey(k));
}

// 校准快照：只在人工点「校准仓库」时写入清单，页面访问只读不改。
export function resourceStorageSnapshot(manifest) {
  const c = manifest && manifest.calibration;
  if (!c || typeof c !== 'object') return null;
  const totalBytes = c.total_bytes;
  const calibratedAt = c.calibrated_at;
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) return null;
  if (typeof calibratedAt !== 'string' || !calibratedAt) return null;
  return {
    totalBytes,
    calibratedAt,
    objectCount: Number.isSafeInteger(c.object_count) ? c.object_count : null,
  };
}

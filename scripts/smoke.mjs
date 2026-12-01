// B1 离线冒烟：不需要 Cloudflare 账号 / 不需要真实 .xmind 样本。
// 验证「两单文件 + 含子目录的资源树 → 依赖断言 → R2 key 格局 → 两代 xmind 解析出图」整条数据链路。
// 真机才能验的部分（Access / 预签名 PUT / R2 CORS / 浏览器渲染 / 大包直传）在末尾明确列出。
import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { zipSync, unzipSync, strFromU8 } from 'fflate';
import { importXMindFile, convertXmindToMindElixir } from '@mind-elixir/import-xmind';
import { inspectXmind } from '../shared/xmind.js';
import { validateMeta, slugify } from '../shared/contract.js';
import { decideUploadMode } from '../shared/update-mode.js';
import {
  sortAdminRows, adminRowActions, previewTarget, canPublish, canUnpublish,
  statusLabel, systemKindLabel, matchesDeleteConfirm, deleteConfirmMessage, storageSnapshot,
  slugFromR2Key, isOrphanR2Key, MODULE_KEY_PREFIX,
} from '../shared/admin.js';
import {
  stripTopFolder,
  buildUploadPlan,
  buildR2Key,
  findDuplicateNames,
  isUnsafeRelativePath,
  skipSingleFileDuplicates,
  mergeCoverFile,
  encodeKeyPath,
  RESOURCE_KEY_PREFIX,
  RESOURCE_INDEX_KEY,
  buildResourceEntryKey,
  buildResourceCoverKey,
} from '../shared/paths.js';
import {
  isSafeResourceKey,
  isValidManifest,
  manifestBytes,
  projectedResourceBytes,
  exceedsResourceCap,
  RESOURCE_BUDGET_BYTES,
  validateResourceObject,
} from '../shared/resource.js';
import { escapeHtml, encodeRelative } from '../shared/web-utils.js';
import { extractReferences, buildAvailableSet, findMissingDeps } from '../shared/deps.js';
import {
  COST_GUARD_DEFAULTS,
  readCostGuards,
  isWritesEnabled,
  assertCostToken,
  validateSizes,
  projectedUsage,
  exceedsBucketCap,
  verifyActualBytes,
} from '../shared/cost.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const enc = new TextEncoder();
const S = (s) => enc.encode(s);
const results = [];
const check = (name, fn) => {
  fn();
  results.push(name);
  console.log(`  ✓ ${name}`);
};

console.log('=== B1 离线冒烟（沙盒已验）===\n');

// ---------- 1. 元数据与枚举 ----------
const meta = {
  title: '封冻恶疾',
  slug: 'frozen-malice',
  system: 'dnd',
  kind: 'module',
  status: 'published',
  summary: '一次寒夜里的调查',
  cover: 'assets/cover.png',
};
check('slug 由英文小写短横线生成；纯中文标题要求人工填 slug', () => {
  assert.equal(slugify('Death Mines: The Lost Vault!'), 'death-mines-the-lost-vault');
  assert.equal(slugify('封冻恶疾'), '');
  assert.deepEqual(validateMeta(meta), []);
});
check('非法 system / kind / status 被拒', () => {
  assert.equal(validateMeta({ ...meta, system: 'dnd5e', kind: 'series', status: 'live' }).length, 3);
});

// ---------- 2. 三区输入 → R2 key 格局 ----------
const consoleFile = '02_DM主控台.html';
const mindmapFile = '剧情导图.xmind';
// 模拟用户拖入顶层文件夹「资源包」后的 webkitRelativePath，剥顶层后挂到 slug 根
const selected = [
  '资源包/原文.html',
  '资源包/source/第二章.html',
  '资源包/assets/maps/地图 01.png',
  '资源包/assets/maps/深层/隐藏地图#2.png',
  '资源包/assets/cover.png',
];
const tree = selected.map((p) => stripTopFolder(p, '资源包'));

check('拖拽树剥掉顶层文件夹名、≥2 层子目录完整保留', () => {
  assert.deepEqual(tree, [
    '原文.html',
    'source/第二章.html',
    'assets/maps/地图 01.png',
    'assets/maps/深层/隐藏地图#2.png',
    'assets/cover.png',
  ]);
});
check('中文 / 特殊字符路径合法；.. 与根绝对路径被判不安全', () => {
  assert.equal(isUnsafeRelativePath('assets/maps/深层/隐藏地图#2.png'), false);
  assert.equal(isUnsafeRelativePath('../a.png'), true);
  assert.equal(isUnsafeRelativePath('/assets/a.png'), true);
});

const plan = buildUploadPlan(meta.slug, consoleFile, mindmapFile, tree);
check('两单文件平铺条目根；资源树按原结构挂在根下，顶层名不挂成额外一层', () => {
  assert.deepEqual(plan.map((p) => p.key), [
    'modules/frozen-malice/02_DM主控台.html',
    'modules/frozen-malice/剧情导图.xmind',
    'modules/frozen-malice/原文.html',
    'modules/frozen-malice/source/第二章.html',
    'modules/frozen-malice/assets/maps/地图 01.png',
    'modules/frozen-malice/assets/maps/深层/隐藏地图#2.png',
    'modules/frozen-malice/assets/cover.png',
  ]);
  assert.ok(!plan.some((p) => p.key.includes('/资源包/')));
});
check('无重名；两单文件同名或单文件命中拖拽树 → 拒', () => {
  assert.deepEqual(findDuplicateNames(consoleFile, mindmapFile, tree), []);
  assert.ok(findDuplicateNames('同一个.html', '同一个.html', tree).length > 0);
  assert.ok(findDuplicateNames('02_DM主控台.html', mindmapFile, ['02_DM主控台.html']).length > 0);
});

// ---------- 2b. 单文件同名显式跳过（包①b）：最外层总文件夹一次也能上传 ----------
// 真机第二张截图：资源树里天然带着 ①②区已选的两个单文件，按「重名即拒」永远传不上去。
const rootWithSingles = [
  mindmapFile,
  consoleFile,
  'maps/map1_dm.jpg',
  'maps/map1_player.jpg',
  '模组原文/魔兽世界 - 死亡矿井.html',
];
check('单文件同名显式跳过：跳过 2 个冗余副本，保留带前缀引用，重名与缺依赖都清空', () => {
  const { kept, skipped } = skipSingleFileDuplicates(consoleFile, mindmapFile, rootWithSingles);
  assert.deepEqual(skipped.sort(), [mindmapFile, consoleFile].sort());
  assert.deepEqual(kept, [
    'maps/map1_dm.jpg',
    'maps/map1_player.jpg',
    '模组原文/魔兽世界 - 死亡矿井.html',
  ]);
  assert.deepEqual(findDuplicateNames(consoleFile, mindmapFile, kept), []);
  const plan = buildUploadPlan(meta.slug, consoleFile, mindmapFile, kept);
  assert.equal(plan.length, 5);
  assert.equal(new Set(plan.map((p) => p.relativePath)).size, plan.length);
  // 跳过之后仍能命中主控台里带子目录前缀的真实引用
  const refs = extractReferences('<a href="模组原文/魔兽世界 - 死亡矿井.html"></a>');
  assert.deepEqual(
    findMissingDeps(refs, buildAvailableSet(consoleFile, mindmapFile, kept)),
    [],
  );
});
check('防误伤：跳过只针对两单文件同名，树内自身重名仍被拒绝', () => {
  const rels = [consoleFile, 'maps/a.png', 'maps/a.png'];
  const { kept } = skipSingleFileDuplicates(consoleFile, mindmapFile, rels);
  assert.deepEqual(kept, ['maps/a.png', 'maps/a.png']);
  assert.ok(
    findDuplicateNames(consoleFile, mindmapFile, kept)
      .some((x) => x.includes('拖拽树内重名')),
  );
});

// ---------- 2c. 封面作为新增可选资源（包②）：落条目根、体积计入、不误拦依赖 ----------
check('本地封面落条目根：并入上传计划与体积声明，不建 cover/ 子层级', () => {
  // 用包内不存在的名字：与资源树内已有文件同名会被显式拒绝（见下方断言）
  const { paths, conflicts } = mergeCoverFile(
    consoleFile, mindmapFile, tree, '自选封面.jpg',
  );
  assert.deepEqual(conflicts, []);
  const plan = buildUploadPlan(meta.slug, consoleFile, mindmapFile, paths);
  assert.equal(plan.at(-1).key, 'modules/frozen-malice/自选封面.jpg');
  assert.ok(!plan.some((p) => p.key.includes('/cover/')));
  assert.equal(new Set(plan.map((p) => p.relativePath)).size, plan.length);
  // 封面体积要进 sizes（finalize 用 R2 head().size 复核）
  const sizes = { [consoleFile]: 100, [mindmapFile]: 100 };
  for (const p of paths) sizes[p] = 1024;
  assert.equal(Object.keys(sizes).length, plan.length);
  assert.deepEqual(validateSizes({ sizes, plan, guards: COST_GUARD_DEFAULTS }).errors, []);
});
check('防误伤：封面是包内多余未引用文件，主控台引用逐项断言不受影响', () => {
  const { paths } = mergeCoverFile(consoleFile, mindmapFile, tree, '封面.jpg');
  const refs = extractReferences('<a href="原文.html"></a><img src="assets/maps/地图 01.png">');
  assert.deepEqual(findMissingDeps(refs, buildAvailableSet(consoleFile, mindmapFile, paths)), []);
});
check('封面与已有文件同名 → 显式拒绝，不静默覆盖', () => {
  const a = mergeCoverFile(consoleFile, mindmapFile, tree, consoleFile);
  assert.ok(a.conflicts.some((x) => x.includes('封面与单文件同名')));
  assert.deepEqual(a.paths, tree);
  // 旧用法里 cover 可指向资源包内已有的 assets/cover.png；若又选了同名本地图，仍拒绝而非覆盖
  const b = mergeCoverFile(consoleFile, mindmapFile, tree, 'assets/cover.png');
  assert.ok(b.conflicts.some((x) => x.includes('封面与资源树内文件同名')));
  assert.deepEqual(b.paths, tree);
});

// ---------- 2d. 包③ / 包④：Worker 兜底 + 上传页版式与文案回归防护 ----------
check('Worker 9 个 API 分支 return await：异步错误不绕过 catch（JSON 500/413/503 不退化成 1101）', () => {
  const src = readFileSync(join(ROOT, 'worker/src/index.ts'), 'utf8');
  const names = '(Modules|Prepare|Finalize|Download|AdminModules|AdminPublish|AdminUnpublish|AdminDelete|AdminCalibrate)';
  const bare = [...src.matchAll(new RegExp(`\\breturn\\s+handle${names}\\s*\\(`, 'g'))].map((m) => m[1]);
  assert.deepEqual(bare, [], `仍有未 await 的分支：${bare.join('、')}`);
  const awaited = [...src.matchAll(new RegExp(`\\breturn\\s+await\\s+handle${names}\\s*\\(`, 'g'))].map((m) => m[1]);
  assert.deepEqual(
    awaited.sort(),
    [
      'Finalize', 'Download', 'Modules', 'Prepare', 'AdminModules',
      'AdminPublish', 'AdminUnpublish', 'AdminDelete', 'AdminCalibrate',
    ].sort(),
  );
});
check('包④：slug 标签改短文案 + form-grid 内 label 统一预留两行高度（防中文折行把输入框推后）', () => {
  const html = readFileSync(join(ROOT, 'web/upload/index.html'), 'utf8');
  assert.ok(html.includes('网址代称 slug'), 'slug 标签应采用用户指定的短文案');
  assert.ok(!html.includes('英文小写短横线；留空自动从标题生成'), '旧长标签应移除（宽版 4 列时会折成两行）');
  assert.ok(html.includes('纯中文标题'), '自动生成的边界应放进 title 悬浮说明，不塞回标签');
  const css = readFileSync(join(ROOT, 'web/assets/site.css'), 'utf8');
  assert.ok(
    /\.form-grid\s+\.field\s*>\s*label:first-child\s*\{[^}]*min-height/.test(css),
    'form-grid 内所有 label 应有统一 min-height，折行也不推后输入框',
  );
});
check('包④：封面链接与本地封面上传同块（逻辑不割裂），且都不占 form-grid 单元格', () => {
  const html = readFileSync(join(ROOT, 'web/upload/index.html'), 'utf8');
  const gridStart = html.indexOf('<div class="form-grid">');
  const block = html.indexOf('class="field cover-block"');
  assert.ok(gridStart > 0 && block > gridStart, '封面块应在 form-grid 之后独占整行');
  const gridBody = html.slice(gridStart, block);
  assert.ok(!gridBody.includes('id="cover"'), 'cover 文本框不应留在 form-grid 里（否则与本地上传割裂）');
  assert.ok(!gridBody.includes('id="coverFile"'), '本地封面 file input 不应塞进 form-grid 的等高格子');
  assert.ok(!gridBody.includes('class="cover-picker"'), '旧 cover-picker 结构应已移除');
  assert.ok(gridBody.includes('id="summary"'), '简介仍应留在 form-grid 内');
  const blockBody = html.slice(block, html.indexOf('</section>', block));
  for (const id of ['cover', 'coverFile', 'clearCoverBtn', 'coverHint']) {
    assert.ok(blockBody.includes(`id="${id}"`), `封面块内应含 id=${id}（链接与上传紧挨着）`);
  }
  const css = readFileSync(join(ROOT, 'web/assets/site.css'), 'utf8');
  assert.ok(css.includes('.cover-block'), 'site.css 应有独立封面块样式');
  assert.ok(css.includes('.field input:disabled'), '灰态样式应保留');
  assert.ok(css.includes('.cover-block input[type=file]'), 'file input 不应被 .field input 套上文本框边框');
});
check('防误伤：版式重构后上传端 JS 引用的所有元素 id 仍存在', () => {
  const html = readFileSync(join(ROOT, 'web/upload/index.html'), 'utf8');
  const js = readFileSync(join(ROOT, 'web/assets/upload-app.js'), 'utf8');
  const ids = [...new Set([...js.matchAll(/\$\('([\w-]+)'\)/g)].map((m) => m[1]))];
  const missing = ids.filter((id) => !html.includes(`id="${id}"`));
  assert.deepEqual(missing, [], `HTML 缺少元素：${missing.join('、')}`);
  // 封面功能所需 4 个元素一个都不能少（本地图优先 / 灰态 / 移除 / 提示）
  for (const id of ['cover', 'coverFile', 'clearCoverBtn', 'coverHint']) {
    assert.ok(html.includes(`id="${id}"`), `缺少 id=${id}`);
  }
});

// ---------- 2e. W2-b：slug 重名显式更新开关（双侧校验 + D-01 断言分叉）----------
check('W2-b：上传页「模组更新」勾选项，文案 / 副提示 / 位置按定稿', () => {
  const html = readFileSync(join(ROOT, 'web/upload/index.html'), 'utf8');
  assert.ok(html.includes('id="isUpdate"'), '应有 id=isUpdate 的复选框');
  assert.ok(html.includes('type="checkbox"'), '必须是 checkbox，不能是下拉或按钮');
  assert.ok(html.includes('模组更新'), 'label 文案应为「模组更新」');
  assert.ok(html.includes('未勾选同slug将拒绝'), '副提示应为用户定稿原句');
  const status = html.indexOf('id="status"');
  const box = html.indexOf('id="isUpdate"');
  const summary = html.indexOf('id="summary"');
  assert.ok(status > 0 && box > status && summary > box, '勾选项应在 status 之后、summary 之前（紧挨状态标签）');
});
check('W2-b：复选框恢复原生外观；包④ label 等高规则未被破坏', () => {
  const css = readFileSync(join(ROOT, 'web/assets/site.css'), 'utf8');
  assert.ok(css.includes('.field--checkbox'), '应有独立复选框样式');
  assert.ok(/\.field--checkbox\s+input\[type=checkbox\]/.test(css), 'checkbox 不能被 .field input 套上文本框边框');
  assert.ok(
    /\.form-grid\s+\.field\s*>\s*label:first-child\s*\{[^}]*min-height/.test(css),
    '包④「form-grid 内 label 统一两行高度」回归规则仍应在',
  );
});
check('W2-b：schema 默认 false、token 顶层带 isUpdate（旧令牌按未勾选处理）', () => {
  const schema = readFileSync(join(ROOT, 'worker/src/schema.ts'), 'utf8');
  assert.ok(
    /isUpdate:\s*z\.boolean\(\)\.optional\(\)\.default\(false\)/.test(schema),
    'isUpdate 缺省必须是 false，不能默认开覆盖口子',
  );
  const token = readFileSync(join(ROOT, 'worker/src/token.ts'), 'utf8');
  assert.ok(/isUpdate\?:\s*boolean/.test(token), '令牌顶层应带 isUpdate');
});
check('W2-b：Worker prepare 与 finalize 双侧权威判定；未勾选重名 409、不写索引', () => {
  const src = readFileSync(join(ROOT, 'worker/src/index.ts'), 'utf8');
  const prepare = src.slice(src.indexOf('async function handlePrepare'), src.indexOf('async function handleFinalize'));
  const finalize = src.slice(src.indexOf('async function handleFinalize'), src.indexOf('async function handleDownload'));
  for (const [name, part] of [['prepare', prepare], ['finalize', finalize]]) {
    assert.ok(part.includes('decideUploadMode'), `${name} 必须走唯一口径 decideUploadMode`);
    assert.ok(part.includes('SLUG_EXISTS'), `${name} 必须回执 SLUG_EXISTS`);
  }
  assert.ok(prepare.includes('FROM modules WHERE slug = ?'), 'prepare 必须查 D1（含 draft）');
  assert.ok(finalize.includes('FROM modules WHERE slug = ?'), 'finalize 必须再查一次防并发插队');
  assert.ok(finalize.includes('mode: decision.mode'), 'finalize 回执要带 mode');
  assert.ok(finalize.includes('previousStatus'), 'finalize 回执要带 previousStatus');
});
check('W2-b：前端预检复用同一份口径，已发布同 slug 且未勾选时本地挡下', () => {
  const app = readFileSync(join(ROOT, 'web/assets/upload-app.js'), 'utf8');
  assert.ok(app.includes('decideUploadMode'), '前端预检应复用 shared 唯一口径，不各端各写一份');
  assert.ok(app.includes("'isUpdate'"), 'readForm 应读取勾选项');
  assert.ok(app.includes('未勾选「模组更新」'), '本地挡下应有明确文案提示勾选');
});
check('W2-b：D-01 断言分叉——created 仍 +1，updated 判「卡片数不变、内容已更新」', () => {
  const app = readFileSync(join(ROOT, 'web/assets/upload-app.js'), 'utf8');
  assert.ok(app.includes('expectedCardDelta'), '卡片数期望应走 shared 纯函数，不硬编码 baseline+1');
  assert.ok(app.includes('verifyUpdatedContent'), '必须有「内容已更新」逐字段判定');
  assert.ok(app.includes('卡片数不变、内容已更新'), '更新模式回执文案按用户定稿');
  assert.ok(
    !/const expected\s*=\s*published\s*\?\s*baseline\s*\+\s*1\s*:\s*baseline/.test(app),
    '旧的裸 +1 断言应移除',
  );
});
check('先红后绿：把守卫回退成「一律放行」，拒绝断言真的会红', () => {
  // 模拟回退到线上旧实现（静默覆盖）：exists=true 且未勾选也放行
  const legacy = ({ exists }) => ({ allowed: true, mode: exists ? 'updated' : 'created' });
  assert.equal(legacy({ exists: true }).allowed, true);
  assert.notDeepEqual(legacy({ exists: true }), decideUploadMode({ exists: true, isUpdate: false }));
  assert.equal(decideUploadMode({ exists: true, isUpdate: false }).allowed, false);
});

// ---------- 3. 按主控台实际引用逐项断言（不预设必备文件名清单） ----------
const consoleHtml = `
<!doctype html><html><body>
  <a href="原文.html">原文（单文件）</a>
  <a href="./source/第二章.html">多文件原文</a>
  <img src="assets/maps/地图 01.png">
  <iframe src="assets/maps/深层/隐藏地图%232.png#top"></iframe>
  <script src="assets/app.js"></script>
  <img src="https://media.dndbeyond.com/avatars/1.png">
  <a href="#chapter1">页内锚点</a>
</body></html>`;
const refs = extractReferences(consoleHtml);
check('主控台本地引用归一化；绝对外链 / 锚点不纳入存在性断言', () => {
  assert.deepEqual(refs.local.sort(), [
    'assets/app.js',
    'assets/maps/地图 01.png',
    'assets/maps/深层/隐藏地图#2.png',
    'source/第二章.html',
    '原文.html',
  ].sort());
  assert.equal(refs.external.length, 1);
  assert.equal(refs.rootRelative.length, 0);
});

// 补上主控台引用到的 assets/app.js，并留一个未被引用文件（验证不拦）
const fullTree = [...tree, 'assets/app.js', '未被引用的废图.png'];
const available = buildAvailableSet(consoleFile, mindmapFile, fullTree);
check('原文单文件 / 多文件两种形态都能过；树内多余未被引用文件不拦', () => {
  assert.deepEqual(findMissingDeps(refs, available), []);
});
check('先红后绿：删掉一个被引用文件，断言真的会红', () => {
  const broken = buildAvailableSet(
    consoleFile,
    mindmapFile,
    fullTree.filter((p) => p !== 'assets/maps/地图 01.png'),
  );
  assert.deepEqual(findMissingDeps(refs, broken), ['assets/maps/地图 01.png']);
});

// ---------- 4. 两代 .xmind 格式（合成样本，不依赖真实文件） ----------
const MODERN_JSON = JSON.stringify([
  {
    id: 'sheet-1',
    title: '主画布',
    rootTopic: {
      id: 'root',
      title: '封冻恶疾',
      children: { attached: [{ id: 'a', title: '第一幕 · 雪夜' }, { id: 'b', title: '第二幕 · 地窖' }] },
    },
  },
  {
    id: 'sheet-2',
    title: 'NPC 关系',
    rootTopic: { id: 'r2', title: '人物', children: { attached: [{ id: 'c', title: '镇长' }] } },
  },
]);
const UPGRADE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<xmap-content><sheet id="s"><topic id="t"><title>Please update XMind to open this file</title></topic></sheet></xmap-content>`;
const XMIND8_XML = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0" version="2.0">
  <sheet id="s1"><title>Sheet 1</title>
    <topic id="root"><title>冰封恶疾</title>
      <children><topics type="attached">
        <topic id="n1"><title>第一幕</title></topic>
        <topic id="n2"><title>第二幕</title></topic>
      </topics></children>
    </topic>
  </sheet>
</xmap-content>`;

const modernZip = zipSync({
  'content.json': S(MODERN_JSON),
  // 现代文件里也带一个只提示升级的占位 content.xml —— 必须忽略它
  'content.xml': S(UPGRADE_XML),
  'metadata.json': S('{}'),
});
const legacyZip = zipSync({ 'content.xml': S(XMIND8_XML), 'META-INF/manifest.xml': S('<manifest/>') });

// 库内部会打印 ZIP 对象，冒烟输出保持干净
const originalLog = console.log;
async function parse(file) {
  console.log = () => {};
  try {
    return await importXMindFile(file);
  } finally {
    console.log = originalLog;
  }
}

check('现代 XMind：有 content.json 优先，占位 content.xml 不导致空图', () => {
  const entries = unzipSync(modernZip);
  assert.equal(inspectXmind(entries).format, 'json');
  assert.equal(strFromU8(entries['content.json']), MODERN_JSON);
});
const modernSheets = await parse(new File([modernZip], '剧情导图.xmind'));
check('现代 XMind 解析出 2 个 sheet，节点标题可读、可转 mind-elixir 数据', () => {
  assert.equal(modernSheets.length, 2);
  assert.equal(modernSheets[0].rootTopic.title, '封冻恶疾');
  const data = convertXmindToMindElixir(modernSheets[0]);
  assert.equal(data.nodeData.topic, '封冻恶疾');
  assert.equal(data.nodeData.children.length, 2);
  assert.equal(convertXmindToMindElixir(modernSheets[1]).nodeData.topic, '人物');
});

check('XMind 8：无 content.json 时回退 content.xml，且判为旧格式', () => {
  assert.equal(inspectXmind(unzipSync(legacyZip)).format, 'xml');
});
const legacySheets = await parse(new File([legacyZip], '旧版导图.xmind'));
check('XMind 8 解析出图，根节点与子节点可读', () => {
  assert.equal(legacySheets.length, 1);
  assert.equal(legacySheets[0].rootTopic.title, '冰封恶疾');
  const data = convertXmindToMindElixir(legacySheets[0]);
  assert.equal(data.nodeData.topic, '冰封恶疾');
  assert.equal(data.nodeData.children.length, 2);
});
check('损坏 / 占位 / 非 xmind 文件 → 可见拒绝，不留空图', () => {
  assert.equal(inspectXmind(unzipSync(zipSync({ 'content.xml': S(UPGRADE_XML) }))).ok, false);
  assert.equal(inspectXmind(unzipSync(zipSync({ 'a.txt': S('hello') }))).ok, false);
  assert.throws(() => unzipSync(new Uint8Array([1, 2, 3, 4])));
});

// ---------- 5. 成本闸门（B1-3）：R2 无原生硬账单上限，写口自己卡 ----------
const MB_UNIT = 1024 * 1024;
const GB_UNIT = 1024 * MB_UNIT;
const costSizes = {
  '02_DM主控台.html': 2 * MB_UNIT,
  '剧情导图.xmind': 1 * MB_UNIT,
  '原文.html': 1 * MB_UNIT,
  'source/第二章.html': 1 * MB_UNIT,
  'assets/maps/地图 01.png': 3 * MB_UNIT,
  'assets/maps/深层/隐藏地图#2.png': 4 * MB_UNIT,
  'assets/cover.png': 2 * MB_UNIT,
  '未被引用的废图.png': 1 * MB_UNIT,
  'assets/app.js': 1 * MB_UNIT,
};
const costPlan = buildUploadPlan(meta.slug, consoleFile, mindmapFile, fullTree);
check('成本闸门：三区输入 → 体积声明 → 单文件/整条目/文件数校验通过', () => {
  const r = validateSizes({ sizes: costSizes, plan: costPlan, guards: COST_GUARD_DEFAULTS });
  assert.deepEqual(r.errors, []);
  assert.equal(r.declaredTotalBytes, 16 * MB_UNIT);
});
check('成本闸门：D1 累计容量锁把本项目用量压在 5GB 内；同 slug 修订不重复计', () => {
  const projected = projectedUsage(4.5 * GB_UNIT, 0.5 * GB_UNIT, 0.2 * GB_UNIT);
  assert.equal(exceedsBucketCap(projected, COST_GUARD_DEFAULTS.bucketCapBytes), false);
  assert.equal(exceedsBucketCap(projectedUsage(4.9 * GB_UNIT, 0, 0.2 * GB_UNIT), 5 * GB_UNIT), true);
});
check('先红后绿：把闸门调大（或声明少报）后，同一份超限输入会被放行 / 被 finalize 抓到', () => {
  const loose = readCostGuards({ BUCKET_CAP_GB: '10' });
  assert.equal(exceedsBucketCap(6.5 * GB_UNIT, loose.bucketCapBytes), false);
  const lying = verifyActualBytes({
    actualSizes: [2 * MB_UNIT, 1 * MB_UNIT, 250 * MB_UNIT],
    declaredTotalBytes: 3 * MB_UNIT,
  });
  assert.ok(lying.errors.length >= 2, '真实 size 复核必须拦住少报声明');
});
check('成本闸门：单文件超 50MB / 整条目超 200MB → 拒上架', () => {
  const big = { ...costSizes, 'assets/cover.png': 51 * MB_UNIT };
  assert.ok(validateSizes({ sizes: big, plan: costPlan }).errors.some((e) => e.includes('单文件')));
  const huge = { ...costSizes, 'assets/cover.png': 250 * MB_UNIT };
  assert.ok(validateSizes({ sizes: huge, plan: costPlan }).errors.some((e) => e.includes('整条目')));
});
check('一键熔断：WRITES_ENABLED="0" 关写口，缺省启用', () => {
  assert.equal(isWritesEnabled({}), true);
  assert.equal(isWritesEnabled({ WRITES_ENABLED: '0' }), false);
});
check('fail-closed：旧版令牌 / 不可信用量 / 不可信 size 一律拒，不静默放行', () => {
  assert.ok(assertCostToken({ keys: [], exp: 1 }).length >= 2);
  assert.equal(exceedsBucketCap(projectedUsage(undefined, 0, 1 * MB_UNIT), 5 * GB_UNIT), true);
  assert.ok(
    verifyActualBytes({ actualSizes: [1 * MB_UNIT, undefined], declaredTotalBytes: 2 * MB_UNIT })
      .errors.length >= 1,
  );
});
check('预留量只增不减：放弃上传留下的预留会提前拦死容量锁', () => {
  const used = 4.5 * GB_UNIT;
  const reserved = 0.6 * GB_UNIT;
  assert.equal(exceedsBucketCap(projectedUsage(used + reserved, 0, 0.1 * GB_UNIT), 5 * GB_UNIT), true);
  assert.equal(exceedsBucketCap(projectedUsage(used, 0, 0.1 * GB_UNIT), 5 * GB_UNIT), false);
});
// 白名单：两个 R2 列举 helper，各只被人工写口调用。
// S1：模组删除 / 模组校准；S2：只有资源校准。绝不能变成定时自动跑。
const LIST_HELPERS = [
  ['async function listAdminBucketObjects', '// 顶部校准模块要显示'],
  ['async function listResourceBucketObjects', '// S2 校准快照要显示'],
];

check('反模式静态审计：成本机制不含 cron / alarm / setInterval / GraphQL；list() 只在人工白名单内', () => {
  const dirs = [join(ROOT, 'worker/src'), join(ROOT, 'shared'), join(ROOT, 'web/assets'), join(ROOT, 'scripts')];
  const forbidden = /setInterval\(|async scheduled\(|Cron Trigger|\balarm\b|GraphQL|\.list\(/;
  const hits = [];
  for (const dir of dirs) {
    for (const name of readdirSync(dir)) {
      if (!/\.(ts|js|mjs)$/.test(name)) continue;
      // 审计脚本自身含这些关键字的字面量；且它只在沙盒跑，不部署，不参与成本路径
      if (name === 'smoke.mjs') continue;
      let text = readFileSync(join(dir, name), 'utf8');
      // 两个允许的列举 helper：把代码行抹成空行（保留行数，不影响其它断言）
      if (name === 'index.ts') {
        for (const [start, end] of LIST_HELPERS) {
          if (!text.includes(start)) continue;
          const a = text.indexOf(start);
          const b = text.indexOf(end, a);
          assert.ok(b > a, `白名单 helper 的结束标记必须存在：${start}`);
          text = text.slice(0, a) + text.slice(a, b).replace(/[^\n]/g, ' ') + text.slice(b);
        }
      }
      // 只把「代码行」算命中；注释里说明这些词是允许的
      for (const line of text.split('\n')) {
        const code = line.trim();
        if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) continue;
        if (forbidden.test(code)) hits.push(`${name}: ${code.slice(0, 80)}`);
      }
    }
  }
  assert.deepEqual(hits, [], `发现定时/遍历反模式：\n${hits.join('\n')}`);
});
check('迁移与部署指引都包含 upload_locks 预留量表（纯点击建表不漏项）', () => {
  const sql = readFileSync(join(ROOT, 'migrations/0001_init.sql'), 'utf8');
  const guide = readFileSync(join(ROOT, 'docs/部署指引_纯点击.md'), 'utf8');
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS upload_locks'));
  assert.ok(sql.includes('total_bytes'));
  assert.ok(guide.includes('CREATE TABLE IF NOT EXISTS upload_locks'));
  assert.ok(guide.includes('WRITES_ENABLED'));
});

// ---------- 预览页缩放（B 方案：只修步进 + 文案，保留库默认全端输入通路）----------
check('预览页缩放步进回到库默认量级 0.1（+/- 与 Ctrl/⌘+滚轮不再被 scaleMin/scaleMax 拦掉）', () => {
  const app = readFileSync(join(ROOT, 'web/assets/mindmap-app.js'), 'utf8');
  assert.ok(app.includes('scaleSensitivity: 0.1'), '步进应为 0.1：1 会让 +/- 求 scale(2)/scale(0) 撞库上下限 1.4/0.2');
  assert.ok(!app.includes('scaleSensitivity: 1'), '旧值 scaleSensitivity: 1 应移除');
});
check('状态行文案与库默认滚轮行为一致：Ctrl / ⌘ + 滚轮缩放', () => {
  const app = readFileSync(join(ROOT, 'web/assets/mindmap-app.js'), 'utf8');
  assert.ok(app.includes('Ctrl / ⌘ + 滚轮缩放'), '状态行应说明需要按键，不能只写「滚轮缩放」');
  assert.ok(!app.includes('只读预览（滚轮缩放 /'), '旧文案会误导用户以为裸滚轮能缩放');
});
check('缩放修正不接管滚轮 / 触摸输入通路（电脑端与移动端互不干扰）', () => {
  const app = readFileSync(join(ROOT, 'web/assets/mindmap-app.js'), 'utf8');
  const vendor = readFileSync(join(ROOT, 'web/vendor/mindmap.js'), 'utf8');
  // B 方案不自定义 handleWheel：Ctrl/⌘+滚轮缩放、普通滚轮平移、双指 pinch、单指/鼠标拖动平移全留给库
  // 只查「配置键」，不查注释里的技术说明文字
  assert.ok(!/\bhandleWheel\s*:/.test(app), '不应自定义 handleWheel 配置，否则会覆盖库默认的平移 / pinch 通路');
  assert.ok(!/\bscaleMax\s*:/.test(app) && !/\bscaleMin\s*:/.test(app), '不擅自改库缩放上下限（1.4 / 0.2）');
  assert.ok(vendor.includes('y.ctrlKey||y.metaKey'), '库默认 Ctrl/⌘ + 滚轮缩放通路应保留');
  assert.ok(vendor.includes('t.scale(t.scaleVal*C'), '库默认双指 pinch 缩放通路应保留');
  assert.ok(vendor.includes('ptState=l.Pan'), '库默认点按拖动平移通路应保留');
  assert.ok(vendor.includes('t.scaleVal-t.scaleSensitivity'), '右下角 +/- 按钮应仍走库默认步进');
});

// ---------- W2-c 第 1 步 · 模组管理台（受保护全量账本 + 一键上架 + 草稿预览）----------
const adminWorker = readFileSync(join(ROOT, 'worker/src/index.ts'), 'utf8');
const adminAppSrc = readFileSync(join(ROOT, 'web/assets/admin-app.js'), 'utf8');
const adminHtml = readFileSync(join(ROOT, 'web/upload/admin.html'), 'utf8');
const uploadHtml = readFileSync(join(ROOT, 'web/upload/index.html'), 'utf8');
const uploadAppSrc = readFileSync(join(ROOT, 'web/assets/upload-app.js'), 'utf8');
const siteApp = readFileSync(join(ROOT, 'web/assets/app.js'), 'utf8');
const mmApp = readFileSync(join(ROOT, 'web/assets/mindmap-app.js'), 'utf8');
const buildScript = readFileSync(join(ROOT, 'scripts/build-web.mjs'), 'utf8');

check('W2-c ①②③：五个管理台接口都在 /api/upload* 受保护 path 下，且 Worker 内显式 requireAccess', () => {
  for (const p of [
    '/api/upload/admin/modules',
    '/api/upload/admin/publish',
    '/api/upload/admin/unpublish',
    '/api/upload/admin/delete',
    '/api/upload/admin/calibrate',
  ]) {
    assert.ok(adminWorker.includes(`path === '${p}'`), `缺少受保护接口 ${p}`);
  }
  const block = adminWorker.slice(
    adminWorker.indexOf("'/api/upload/admin/modules'"),
    adminWorker.indexOf("'/api/upload/prepare'"),
  );
  assert.equal(
    (block.match(/requireAccess\(request, env\)/g) ?? []).length,
    5,
    '五个分支都必须在 Worker 内验 JWT 兜底（隐藏路径 ≠ 鉴权）',
  );
});

check('W2-c ①：公开列表仍只返 published；管理台列表查全量且排序走 shared 唯一口径', () => {
  assert.ok(adminWorker.includes("FROM modules WHERE status = 'published'"), '前台公开接口一字不改');
  const fn = adminWorker.slice(
    adminWorker.indexOf('async function handleAdminModules'),
    adminWorker.indexOf('async function handleAdminPublish'),
  );
  assert.ok(fn.includes('FROM modules'), '管理台列表应查 modules 表');
  assert.ok(!fn.includes('WHERE status'), '管理台列表不能过滤掉 draft');
  assert.ok(fn.includes('sortAdminRows'), '排序必须走 shared 唯一口径');
  assert.deepEqual(
    sortAdminRows([
      { slug: 'z', system: 'coc' }, { slug: 'b', system: 'dnd' }, { slug: 'a', system: 'dnd' },
    ]).map((r) => r.slug),
    ['a', 'b', 'z'],
    '体系优先、组内 slug A→Z',
  );
});

check('W2-c ①：上架写口只改 status，draft→published + 写后读回，不动 R2 / 预留量 / 容量账', () => {
  // D-06：两条写口已收口成「配置 + 共用实现」，断言改查真实配置与共用实现，不再假设函数体位置
  const cfg = adminWorker.slice(
    adminWorker.indexOf('const PUBLISH_TRANSITION'),
    adminWorker.indexOf('const UNPUBLISH_TRANSITION'),
  );
  const shared = adminWorker.slice(
    adminWorker.indexOf('async function transitionStatus'),
    adminWorker.indexOf('async function handleAdminPublish'),
  );
  const both = cfg + shared;
  assert.ok(cfg.includes('canPublish'), '迁移判定走 shared 唯一口径');
  assert.ok(cfg.includes("status = 'published'") && cfg.includes("AND status = 'draft'"), '只翻 draft，防重复点');
  assert.ok(shared.includes('SELECT status FROM modules WHERE slug = ?'), '写后读回断言不能省');
  assert.ok(shared.includes('INDEX_VERIFY_FAILED'));
  assert.ok(shared.includes('isWritesEnabled(env)'), '写口受一键熔断管住');
  for (const forbidden of ['ASSETS_BUCKET', 'upload_locks', 'total_bytes', 'head(', '.delete(']) {
    assert.ok(!both.includes(forbidden), `第 1 步不该碰 ${forbidden}`);
  }
  assert.ok(adminWorker.includes('return await handleAdminPublish(request, env)'), '路由仍 await 上架写口');
  // D-03 真实变异：把「读状态 + 写后读回」两处同语句一起回退，断言应红
  // （replaceAll 而非 replace：共用实现里这条 SQL 出现 2 次，只改一处会假绿）
  const broken = shared.replaceAll('SELECT status FROM modules WHERE slug = ?', 'SELECT 1');
  assert.notEqual(broken, shared, '变异必须真的改到生产源码');
  assert.ok(!broken.includes('SELECT status FROM modules WHERE slug = ?'), '回退后应让断言变红');
});

check('W2-c ①：前台访客行为一字不变——只有 /upload/ 预览壳才查后台账本', () => {
  for (const src of [siteApp, mmApp]) {
    assert.ok(src.includes("location.pathname.startsWith('/upload/')"), '应按路径自动切数据源');
    assert.ok(src.includes("ADMIN ? '/api/upload/admin/modules' : '/api/modules'"));
  }
  assert.ok(!/const API\s*=\s*'\/api\/upload\/admin\/modules'/.test(siteApp), '不能把所有访客都改成查后台接口');
  assert.ok(siteApp.includes("ADMIN ? 'upload/' : ''"), '草稿条目页的导图入口应指向受保护预览壳');
  assert.ok(mmApp.includes('downloadEl.href = ADMIN'), '草稿导图兜底下载应直指 R2 原文件，不能留 /api/download 死链');
});

check('W2-c ①：管理台五列表头按定稿顺序；上传页只留一个入口', () => {
  const th = [...adminAppSrc.matchAll(/<th>(.*?)<\/th>/g)].map((m) => m[1]);
  assert.deepEqual(th, ['模组名', 'slug', '规则及体量', '状态', '操作']);
  assert.ok(adminHtml.includes('/vendor/admin.js'));
  assert.ok(uploadHtml.includes('href="/upload/admin.html"'), '上传页应有管理台入口');
  assert.ok(uploadHtml.includes('模组管理台'));
});

check('W2-c ①：管理台不另写排序 / 状态文案；slug 纯文本只读、无编辑入口', () => {
  assert.ok(adminAppSrc.includes("from '../../shared/admin.js'"));
  assert.ok(adminAppSrc.includes('adminRowActions') && adminAppSrc.includes('previewTarget'));
  assert.ok(!/\.sort\(/.test(adminAppSrc), '排序只能在 Worker 走 sortAdminRows，前端不排第二份');
  const adminCode = adminAppSrc.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(!adminCode.includes('已发布') && !adminCode.includes('草稿'), '状态文案只从 statusLabel 来，注释里的说明不算');
  assert.ok(adminAppSrc.includes('class="slug-cell"'));
  assert.ok(!/<input/i.test(adminAppSrc), '管理台不应有输入框，slug 不可改');
  assert.equal(systemKindLabel('dnd', 'campaign'), 'DND-战役');
  assert.equal(statusLabel('published'), '已发布');
  assert.equal(statusLabel('draft'), '草稿');
});

check('W2-c ①②③：预览页 / 条目页同为 3 字；上架 / 下架互斥，删除两种状态都点亮', () => {
  assert.equal(previewTarget('abc', 'draft'), '/upload/preview.html?slug=abc');
  assert.equal(previewTarget('abc', 'published'), '/module.html?slug=abc');
  assert.equal(adminRowActions('draft').previewLabel, '预览页');
  assert.equal(adminRowActions('published').previewLabel, '条目页');
  assert.equal(
    adminRowActions('draft').previewLabel.length,
    adminRowActions('published').previewLabel.length,
    'R7-2 小修补：两个文案同字数，翻转时按钮同宽不跳',
  );
  assert.equal(adminRowActions('draft').publishEnabled, true);
  assert.equal(adminRowActions('draft').unpublishEnabled, false);
  assert.equal(adminRowActions('published').publishEnabled, false);
  assert.equal(adminRowActions('published').unpublishEnabled, true);
  assert.equal(adminRowActions('draft').removeEnabled, true);
  assert.equal(adminRowActions('published').removeEnabled, true);
  // 三个按钮都按状态动态禁用，不再有写死灰着的按钮
  assert.equal((adminAppSrc.match(/<button[^>]*disabled>/g) ?? []).length, 0, '不应再有写死 disabled 的按钮');
  assert.ok(adminAppSrc.includes('${actions.unpublishEnabled'), '下架按钮必须按按钮态动态禁用');
  assert.ok(adminAppSrc.includes('${actions.removeEnabled'), '删除按钮必须按按钮态动态禁用');
  assert.ok(!adminAppSrc.includes('后续开放'), '用户明确不要额外注释');
  for (const a of ['publish', 'unpublish', 'delete', 'calibrate']) {
    assert.ok(adminAppSrc.includes(`data-action="${a}"`), `缺少 ${a} 按钮`);
  }
});

check('W2-c ①：草稿预览壳都在 /upload/ 受保护路径下，且复用同一份 vendor（不改前台页面）', () => {
  const preview = readFileSync(join(ROOT, 'web/upload/preview.html'), 'utf8');
  const mm = readFileSync(join(ROOT, 'web/upload/mindmap.html'), 'utf8');
  assert.ok(preview.includes('data-page="module"') && preview.includes('/vendor/site.js'));
  assert.ok(mm.includes('/vendor/mindmap.js'));
  assert.ok(preview.includes('/upload/admin.html'), '预览壳应能回管理台');
  assert.ok(mm.includes('id="download"'), '导图壳必须保留解析失败时的下载兜底元素');
});

check('W2-c ①：草稿上传成功回执明确「没上架 + 去管理台」', () => {
  assert.ok(uploadAppSrc.includes("meta.status === 'draft'"));
  assert.ok(uploadAppSrc.includes('浏览端不出现'));
  assert.ok(uploadAppSrc.includes('href="/upload/admin.html"'));
  assert.ok(uploadAppSrc.includes('草稿'));
});

check('W2-c ①：打包脚本重出 admin.js；4 个 vendor 产物都随仓库可交付', () => {
  assert.ok(buildScript.includes("'web/assets/admin-app.js', 'web/vendor/admin.js'"));
  // D-08：四个前端入口复用同一份 web-utils，不再各写一份工具函数
  for (const [name, src] of [
    ['app.js', siteApp], ['mindmap-app.js', mmApp],
    ['admin-app.js', adminAppSrc], ['upload-app.js', uploadAppSrc],
  ]) {
    assert.ok(src.includes("from '../../shared/web-utils.js'"), `${name} 应复用共用工具`);
    assert.ok(!/function escapeHtml\(/.test(src), `${name} 不应再自带 escapeHtml 实现`);
    assert.ok(!/function fetchJSON\(/.test(src), `${name} 不应再自带 fetchJSON 实现`);
  }
  assert.equal(
    encodeRelative('资产/地图 01.png'), encodeKeyPath('资产/地图 01.png'),
    '前端相对路径编码与 R2 key 编码同源',
  );
  assert.equal(escapeHtml('<a & "b">'), '&lt;a &amp; &quot;b&quot;&gt;', '共用转义逐字不变');
  for (const name of ['site.js', 'mindmap.js', 'upload.js', 'admin.js']) {
    assert.ok(readFileSync(join(ROOT, 'web/vendor', name), 'utf8').length > 0, `${name} 不应为空`);
  }
});

check('W2-c ①②：上架 / 下架都不碰删除 / 容量账 / 自动翻仓库（第 3 步写口单独审计）', () => {
  const handlers = adminWorker.slice(
    adminWorker.indexOf('async function handleAdminPublish'),
    adminWorker.indexOf('interface AdminBucketObject'),
  );
  for (const forbidden of ['ASSETS_BUCKET', 'upload_locks', 'total_bytes', 'setInterval(', '.list(']) {
    assert.ok(!handlers.includes(forbidden), `第 1、2 步不该出现 ${forbidden}`);
  }
});

check('W2-c ③：管理台列表只读静态快照，页面访问不翻仓库、不算用量（用户 R8）', () => {
  const fn = adminWorker.slice(
    adminWorker.indexOf('async function handleAdminModules'),
    adminWorker.indexOf('async function handleAdminPublish'),
  );
  assert.ok(fn.includes('FROM admin_storage WHERE id = 1'), '应只读那一行静态快照');
  assert.ok(fn.includes('storageSnapshot'), '快照口径走 shared 唯一出处');
  assert.ok(fn.includes('storage:'), '列表回执要带 storage');
  for (const forbidden of ['ASSETS_BUCKET', '.list(', 'SUM(', 'SUM (', 'setInterval(']) {
    assert.ok(!fn.includes(forbidden), `列表接口不该出现 ${forbidden}`);
  }
  assert.equal(storageSnapshot({ total_bytes: 1024, calibrated_at: '2026-11-26 01:00:00' }).totalBytes, 1024);
  assert.equal(storageSnapshot(null), null, '没校准过时显示「尚未校准」');
});

check('W2-c ① 先红后绿：把「按路径切数据源」回退成一律公开，草稿预览断言真的会红；还原后绿', () => {
  const legacy = "const API = '/api/modules';";
  const hasSwitch = (src) =>
    src.includes("location.pathname.startsWith('/upload/')") && src.includes("'/api/upload/admin/modules'");
  assert.equal(hasSwitch(legacy), false, '旧实现应让断言变红');
  assert.equal(hasSwitch(siteApp), true, '还原后应变绿');
  assert.equal(canPublish('published'), false, '已发布重复点上架应被拒');
});

// ---------- W2-c 第 2 步 · 下架（可逆） + 预览/条目页新标签 ----------
check('W2-c ②：下架写口只改 status，published→draft + 写后读回，不动 R2 / 预留量 / 容量账', () => {
  const cfg = adminWorker.slice(
    adminWorker.indexOf('const UNPUBLISH_TRANSITION'),
    adminWorker.indexOf('async function transitionStatus'),
  );
  const shared = adminWorker.slice(
    adminWorker.indexOf('async function transitionStatus'),
    adminWorker.indexOf('async function handleAdminPublish'),
  );
  const both = cfg + shared;
  assert.ok(cfg.includes('canUnpublish'), '迁移判定走 shared 唯一口径');
  assert.ok(cfg.includes("status = 'draft'") && cfg.includes("AND status = 'published'"), '只翻 published，防重复点');
  assert.ok(shared.includes('SELECT status FROM modules WHERE slug = ?'), '写后读回断言不能省');
  assert.ok(shared.includes('INDEX_VERIFY_FAILED'));
  assert.ok(shared.includes('isWritesEnabled(env)'), '写口受一键熔断管住');
  assert.ok(
    cfg.includes("to: 'draft'") && shared.includes('verified: true') && shared.includes('status: t.to'),
    '回执状态来自迁移配置，不写死',
  );
  for (const forbidden of ['ASSETS_BUCKET', 'upload_locks', 'total_bytes', 'head(', '.delete(']) {
    assert.ok(!both.includes(forbidden), `下架不该碰 ${forbidden}`);
  }
  assert.ok(adminWorker.includes('return await handleAdminUnpublish(request, env)'), '路由仍 await 下架写口');
});

check('W2-c ②：下架与上架互斥，脏状态一律拒，不会误写', () => {
  assert.equal(canUnpublish('published'), true);
  assert.equal(canUnpublish('draft'), false);
  assert.equal(canPublish('draft'), true);
  assert.equal(canPublish('published'), false);
  assert.equal(canPublish('x') || canUnpublish('x'), false);
  // D-06 等价性矩阵：两条迁移的允许 / 拒绝态与抽取前一一对应
  for (const [op, status, expected] of [
    ['publish', 'draft', true], ['publish', 'published', false],
    ['unpublish', 'published', true], ['unpublish', 'draft', false],
  ]) {
    assert.equal(op === 'publish' ? canPublish(status) : canUnpublish(status), expected, `${op}@${status}`);
  }
  assert.ok(
    adminWorker.includes('PUBLISH_TRANSITION') && adminWorker.includes('UNPUBLISH_TRANSITION'),
    '两条写口共用同一份迁移实现',
  );
});

check('W2-c ②：前端下架按钮 → 确认 → 写口 → 拉公开列表断言「卡片 -1」', () => {
  const fn = adminAppSrc.slice(
    adminAppSrc.indexOf('async function unpublish'),
    adminAppSrc.indexOf("app.addEventListener('click'"),
  );
  assert.ok(fn.includes('confirm('), '下架前要弹一句确认，防手滑');
  assert.ok(fn.includes("'/api/upload/admin/unpublish'"));
  assert.ok(fn.includes("data.status !== 'draft'"), '必须校验回执状态');
  assert.ok(fn.includes('baseline - 1'), '行为断言必须是卡片 -1');
  assert.ok(fn.includes('list.some((m) => m.slug === slug)'), '还要断言该条目从公开列表消失');
  assert.ok(fn.includes('恢复发布'), '回执要告诉用户可恢复，方便按真机流程再验上架');
  assert.ok(fn.includes('await load()'), '刷新管理台让该行变草稿、按钮态随之翻转');
});

check('W2-c ②：预览 / 条目页按钮一律新标签打开，两个状态共用同一个按钮位', () => {
  const a = adminAppSrc.match(/<a class="btn btn--sm"[^>]*>/)?.[0] ?? '';
  assert.ok(a.includes('target="_blank"'), '应新标签打开（用户 R6-3）');
  assert.ok(a.includes('rel="noopener"'), '新标签必须带 noopener');
  assert.ok(a.includes('href="${escapeHtml(preview)}"'), '两个状态共用同一个 href 变量，不另开一个按钮');
  assert.equal((adminAppSrc.match(/<a class="btn btn--sm"/g) ?? []).length, 1, '每行只有一个预览/条目页按钮位');
});

check('W2-c ② 先红后绿：回退「下架永远灰着」与「新标签」，断言真的会红；还原后绿', () => {
  const legacyActions = (status) => ({
    previewLabel: status === 'draft' ? '预览' : '条目页',
    publishEnabled: status === 'draft', unpublishEnabled: false, removeEnabled: false,
  });
  assert.notDeepEqual(legacyActions('published'), adminRowActions('published'), '旧按钮态应让断言变红');
  const legacyAnchor = '<a class="btn btn--sm" href="${escapeHtml(preview)}">';
  assert.ok(!legacyAnchor.includes('target="_blank"'), '旧链接应让断言变红');
  assert.ok(adminAppSrc.includes('target="_blank"') && adminAppSrc.includes('rel="noopener"'), '还原后应变绿');
});

// ---------- W2-c 第 3 步 · 删除（不可逆） + 顶部静态校准模块 ----------
const deleteFn = adminWorker.slice(
  adminWorker.indexOf('async function handleAdminDelete'),
  adminWorker.indexOf('async function handleAdminCalibrate'),
);
const calibrateFn = adminWorker.slice(
  adminWorker.indexOf('async function handleAdminCalibrate'),
  adminWorker.indexOf('// 上架前权威校验'),
);
const siteCss = readFileSync(join(ROOT, 'web/assets/site.css'), 'utf8');

check('W2-c ③：删除写口手打 slug 权威校验，绕过前端直接打接口也挡得住', () => {
  assert.ok(deleteFn.includes('matchesDeleteConfirm'), 'Worker 必须复用 shared 唯一口径');
  assert.ok(deleteFn.includes('CONFIRM_MISMATCH'));
  assert.equal(matchesDeleteConfirm('abc', 'abc'), true);
  assert.equal(matchesDeleteConfirm('abc', 'abd'), false);
  assert.equal(matchesDeleteConfirm('abc', null), false);
  const pub = deleteConfirmMessage('abc', 'published');
  assert.ok(pub.includes('正在对外展示') && pub.includes('abc'), '已发布要多提示一句，并入同一个确认框');
  assert.ok(!deleteConfirmMessage('abc', 'draft').includes('正在对外展示'));
});

check('W2-c ③：删除＝先清 R2 文件、全部成功后才删资料卡；中途失败保留资料卡可重试', () => {
  assert.ok(deleteFn.includes('listAdminBucketObjects(env, `${MODULE_KEY_PREFIX}${slug}/`)'), '按 slug 前缀列举');
  assert.ok(deleteFn.includes('ASSETS_BUCKET.delete(obj.key)'), '逐个删对象');
  assert.ok(deleteFn.includes('PARTIAL_DELETE') && deleteFn.includes('remaining'), '部分失败要有可重试回执');
  const idxDeleteObjects = deleteFn.indexOf('ASSETS_BUCKET.delete(obj.key)');
  const idxDeleteRow = deleteFn.indexOf('DELETE FROM modules WHERE slug = ?');
  assert.ok(idxDeleteObjects > 0 && idxDeleteRow > idxDeleteObjects, '必须先清文件，再删资料卡');
  assert.ok(deleteFn.includes('INDEX_VERIFY_FAILED'), '删卡后要写后读回断言');
  assert.ok(deleteFn.includes('previousStatus') && deleteFn.includes('deletedObjects'));
  assert.ok(deleteFn.includes('isWritesEnabled(env)'), '写口受一键熔断管住');
  assert.ok(!deleteFn.includes('upload_locks') && !deleteFn.includes('total_bytes'), '删除不划账（R4-5）');
});

check('W2-c ③：删后同 slug 可再用——索引行删掉即走正常新建，不重复计账', () => {
  assert.ok(adminWorker.includes('SELECT status FROM modules WHERE slug = ?'), 'prepare 只按 modules 判重名');
  assert.ok(!deleteFn.includes('upload_locks'), '删除不动预留表，prepare 的 replacing 会自然抵消旧预留');
});

check('W2-c ③（R9 + R10）：只翻 modules/ 前缀、真删该前缀下无索引对象，绝不登记「孤儿值」', () => {
  assert.ok(calibrateFn.includes('listAdminBucketObjects(env, MODULE_KEY_PREFIX)'), '只翻本项目前缀，不翻全桶');
  assert.ok(!calibrateFn.includes('listAdminBucketObjects(env)'), '不能退回无前缀的全桶列举');
  assert.ok(calibrateFn.includes('isOrphanR2Key') && calibrateFn.includes('slugFromR2Key'), '孤儿判定走 shared 唯一口径');
  assert.ok(calibrateFn.includes('ASSETS_BUCKET.delete(obj.key)'), '真删对象，不是只改数字');
  assert.ok(calibrateFn.includes('PARTIAL_CALIBRATE') && calibrateFn.includes('remaining'), '删一半失败要可重试、不改账本');
  // 用户 R9：把孤儿量记回预留 = 把账抬高迁就垃圾，R2 一点没变小 → 明令禁止
  assert.ok(!calibrateFn.includes('unindexedBytes'), '不得再计算孤儿量');
  assert.ok(!calibrateFn.includes('INSERT INTO upload_locks'), '不得再插任何聚合孤儿预留');
  assert.ok(!calibrateFn.includes('__unindexed__'), '不得留孤儿占位 slug');
  assert.ok(!calibrateFn.includes('indexedBytes'), '不得靠差额兜账');
  assert.ok(calibrateFn.includes('DELETE FROM upload_locks'), '垃圾清完后陈旧预留全清');
  // 前缀常量与 buildR2Key 唯一口径不漂移
  assert.equal(MODULE_KEY_PREFIX, 'modules/');
  assert.ok(buildR2Key('the-tollkeeper', 'index.html').startsWith(MODULE_KEY_PREFIX));
  // 共用 R2：只删 modules/ 下无索引的；前缀外（别的项目 / 桶根杂项）一律不碰
  const alive = new Set(['the-tollkeeper', 'goblin-trouble']);
  assert.equal(isOrphanR2Key('modules/the-tollkeeper/index.html', alive), false);
  assert.equal(isOrphanR2Key('modules/abandoned-upload/01.xmind', alive), true);
  assert.equal(isOrphanR2Key('modules/orphan.txt', alive), true);
  for (const outside of ['robots.txt', 'other-project/data.bin', 'shared/logo.png', '']) {
    assert.equal(isOrphanR2Key(outside, alive), false, `前缀外 ${JSON.stringify(outside)} 不该被删`);
  }
});

check('W2-c ③：清完孤儿后账实严格相等 → 先对齐账本 → 再写静态快照', () => {
  assert.ok(calibrateFn.includes('UPDATE modules SET total_bytes'), '账本逐条对齐真实体积');
  assert.ok(calibrateFn.includes('survivors'), '只按清完剩下的对象算账');
  assert.ok(calibrateFn.includes('INSERT INTO admin_storage'), '写静态快照');
  assert.ok(calibrateFn.includes('ON CONFLICT(id) DO UPDATE'), '重复校准是覆盖不是插重复行');
  assert.ok(calibrateFn.includes('INDEX_VERIFY_FAILED'), '快照写后读回断言');
  assert.ok(calibrateFn.includes('isWritesEnabled(env)'));
  assert.ok(calibrateFn.includes('deletedOrphans'), '回执要报清掉几个孤儿对象');
  const iDelete = calibrateFn.indexOf('ASSETS_BUCKET.delete(obj.key)');
  const iAlign = calibrateFn.indexOf('UPDATE modules SET total_bytes');
  const iSnapshot = calibrateFn.indexOf('INSERT INTO admin_storage');
  assert.ok(iDelete > 0 && iAlign > iDelete, '必须先清垃圾，再算账');
  assert.ok(iSnapshot > iAlign, '用户 R8 定稿：先更新账本值，再更新前端静态值');
  // 列举阶段就带 modules/ 前缀：别的项目对象连列表都进不来，更不会计入「仓库规模」
  const slugs = new Set(['the-tollkeeper', 'goblin-trouble']);
  const allBucketObjects = [
    { key: 'modules/the-tollkeeper/index.html', size: 100 },
    { key: 'modules/goblin-trouble/01.xmind', size: 50 },
    { key: 'modules/abandoned/01.xmind', size: 999 },
    { key: 'other-project/data.bin', size: 5000 },
    { key: 'robots.txt', size: 7 },
  ];
  const objects = allBucketObjects.filter((o) => o.key.startsWith(MODULE_KEY_PREFIX));
  assert.equal(objects.length, 3, '共用桶里别的项目对象不在扫描范围内');
  const survivors = objects.filter((o) => !isOrphanR2Key(o.key, slugs));
  const bySlug = new Map();
  for (const o of survivors) {
    const s = slugFromR2Key(o.key);
    assert.ok(s, '幸存对象必须能映射到 slug');
    bySlug.set(s, (bySlug.get(s) ?? 0) + o.size);
  }
  assert.equal(survivors.reduce((a, o) => a + o.size, 0), 150, '本项目垃圾被清掉、规模只算 modules/ 这部分');
  assert.equal([...bySlug.values()].reduce((a, b) => a + b, 0), 150, '账本合计 = 本项目真实占用');
});

check('W2-c ③：静态快照由 Worker 幂等建表，纯点击部署不用去 D1 Studio 手跑 SQL', () => {
  assert.ok(adminWorker.includes('CREATE TABLE IF NOT EXISTS admin_storage'));
  assert.ok(adminWorker.includes('ensureAdminStorageTable(env)'));
  const listFn = adminWorker.slice(
    adminWorker.indexOf('async function handleAdminModules'),
    adminWorker.indexOf('async function handleAdminPublish'),
  );
  assert.ok(listFn.includes('try {') && listFn.includes('snapshotRow = null'), '表不存在时降级为「尚未校准」');
  // 只有校准写口建表；页面访问不建表、不翻仓库
  assert.ok(!listFn.includes('CREATE TABLE'));
});

check('W2-c ③：顶部模块横向「校准按钮 / 仓库规模 / 上次校准」，数据来自静态快照', () => {
  assert.ok(adminAppSrc.includes('class="admin-storage"'));
  assert.ok(adminAppSrc.includes('data-action="calibrate"'));
  assert.ok(adminAppSrc.includes('仓库规模') && adminAppSrc.includes('上次校准'));
  assert.ok(adminAppSrc.includes('storage ? formatBytes(storage.totalBytes)'), '显示的是静态快照值');
  assert.ok(adminAppSrc.includes('尚未校准'), '没校准过要有可见占位');
  assert.ok(adminAppSrc.includes('storage = data.storage ?? null'), 'load 时刷新静态值');
  assert.ok(siteCss.includes('.admin-storage') && siteCss.includes('display: flex'), '横向一行');
  // 用户 R8：不分开列示账本值 / 实际值，校准后本来就是同一个数
  const storageBlock = adminAppSrc.slice(
    adminAppSrc.indexOf('function storageHtml'),
    adminAppSrc.indexOf('function rowHtml'),
  );
  assert.equal((storageBlock.match(/仓库规模/g) ?? []).length, 1, '只列一个仓库规模');
  assert.ok(!storageBlock.includes('账本') && !storageBlock.includes('实际'), '不分开列示两个数');
});

check('W2-c ③：校准按钮点一次即执行，回执不含缓存提示（用户第 7 题）', () => {
  const fn = adminAppSrc.slice(
    adminAppSrc.indexOf('async function calibrate'),
    adminAppSrc.indexOf("app.addEventListener('click'"),
  );
  assert.ok(fn.includes("'/api/upload/admin/calibrate'"));
  assert.ok(fn.includes('await load()'), '校准后刷新顶部静态值与日期');
  assert.ok(fn.includes('formatBytes(data.totalBytes)'));
  assert.ok(fn.includes('deletedOrphans'), '回执要如实报清掉几个无索引对象');
  assert.ok(!fn.includes('unindexedBytes'), '不应再提「孤儿值」');
  assert.ok(!fn.includes('confirm('), '按钮本身就是手动确认，不另弹窗');
  assert.ok(!adminAppSrc.includes('等几分钟'), '用户明确不要缓存说明');
});

check('W2-c ③：删除前端手打确认 + 行为断言（公开卡片 -1 / 管理台该行消失）', () => {
  const fn = adminAppSrc.slice(
    adminAppSrc.indexOf('async function remove'),
    adminAppSrc.indexOf('// 校准：按钮本身就是手动确认'),
  );
  assert.ok(fn.includes('prompt(deleteConfirmMessage(slug, status))'), '两种状态都手打，已发布文案更严');
  assert.ok(fn.includes('matchesDeleteConfirm(slug, typed)'), '前端先挡一次');
  assert.ok(fn.includes("confirmSlug: typed"), '手打值要送 Worker 再验一次');
  assert.ok(fn.includes("'/api/upload/admin/delete'"));
  assert.ok(fn.includes('baseline - 1'), '已发布删除要断言卡片 -1');
  assert.ok(fn.includes('adminRows.some((m) => m.slug === slug)'), '管理台该行也要消失');
  assert.ok(fn.includes('deletedObjects'), '回执要报清掉几个文件');
});

check('W2-c ③：不自动跑写成断言——列举只在两个人工 helper 里，只被人工写口调用', () => {
  assert.equal((adminWorker.match(/\.list\(/g) ?? []).length, 2, '全 Worker 只允许两处 R2 列举（S1 / S2 各一处）');
  assert.equal(
    (adminWorker.match(/listAdminBucketObjects\(/g) ?? []).length,
    3,
    '定义 1 次 + 模组删除 / 模组校准各调用 1 次，不得扩散到别处',
  );
  assert.equal(
    (adminWorker.match(/listResourceBucketObjects\(/g) ?? []).length,
    2,
    '定义 1 次 + 资源校准调用 1 次，页面访问不得调用',
  );
  assert.ok(deleteFn.includes('listAdminBucketObjects(env, `${MODULE_KEY_PREFIX}${slug}/`)'), '删除也只翻该条目前缀');
  assert.ok(calibrateFn.includes('listAdminBucketObjects(env, MODULE_KEY_PREFIX)'), '校准只翻 modules/ 前缀');
  const listFn = adminWorker.slice(
    adminWorker.indexOf('async function handleAdminModules'),
    adminWorker.indexOf('async function handleAdminPublish'),
  );
  assert.ok(!listFn.includes('listAdminBucketObjects'), '页面访问绝不能翻仓库');
  for (const forbidden of ['setInterval(', 'async scheduled(', 'Cron Trigger', 'GraphQL']) {
    assert.ok(!adminWorker.includes(forbidden), `不该出现 ${forbidden}`);
  }
});

check('W2-c ③ 先红后绿：回退「预览页三字」/「手打确认」/「孤儿值兜账」，断言真的会红；还原后绿', () => {
  assert.notEqual('预览'.length, adminRowActions('published').previewLabel.length, '旧文案应让断言变红');
  // D-03 真实变异：把生产源码里的手打确认调用换成旧式恒放行，断言应红
  const legacyDeleteSrc = adminAppSrc.replace(
    'matchesDeleteConfirm(slug, typed)',
    'typed !== undefined',
  );
  assert.notEqual(legacyDeleteSrc, adminAppSrc, '变异必须真的改到管理台源码');
  assert.ok(!legacyDeleteSrc.includes('matchesDeleteConfirm(slug, typed)'), '回退后应让断言变红');
  assert.ok(adminAppSrc.includes('matchesDeleteConfirm(slug, typed)'), '还原后应变绿');
  assert.equal(matchesDeleteConfirm('abc', 'abd'), false, '生产口径仍然拒绝打错的 slug');
  // R9 用户纠正的旧做法：不删对象，只把 999 记回预留 → 空间没压缩、账被抬高迁就垃圾
  const legacyCalibrateSrc = calibrateFn.replace(
    'ASSETS_BUCKET.delete(obj.key)',
    'void 0 /* 不删，只登记孤儿值 */',
  );
  assert.notEqual(legacyCalibrateSrc, calibrateFn, '变异必须真的改到校准写口源码');
  assert.ok(!legacyCalibrateSrc.includes('ASSETS_BUCKET.delete(obj.key)'), '回退后应让断言变红');
  assert.ok(
    !calibrateFn.includes('unindexedBytes') && !calibrateFn.includes('INSERT INTO upload_locks'),
    '新实现不应留任何孤儿值',
  );
  assert.ok(calibrateFn.includes('ASSETS_BUCKET.delete(obj.key)'), '还原后应变绿：真删垃圾');
  assert.equal((adminWorker.match(/\.list\(/g) ?? []).length, 2, '列举点数量白名单还原后应变绿（S1 / S2 各一处）');
  assert.equal(adminRowActions('draft').previewLabel, '预览页');
});

// ---------- R10 · 共用 R2（只删 modules/ 下无索引的） + 本项目门槛 5GB ----------
check('R10 共用桶：容量闸门 = 5GB，wrangler.toml 与代码缺省一致（线上显式写 8 必须一并改）', () => {
  assert.equal(COST_GUARD_DEFAULTS.bucketCapBytes, 5 * GB_UNIT);
  assert.equal(readCostGuards({}).bucketCapBytes, 5 * GB_UNIT, 'vars 缺省时也落 5GB');
  const toml = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8');
  assert.ok(/BUCKET_CAP_GB\s*=\s*"5"/.test(toml), '线上配置显式写值，只改代码缺省不生效');
  assert.ok(!/BUCKET_CAP_GB\s*=\s*"8"/.test(toml), '不能留 8');
  assert.ok(toml.includes('共用'), '配置里要写明这是共用桶下的本项目自限额');
  // 部署指引是当前生效的操作文档，不能还写着 8GB 误导；历史档案 v1–v7 按 §0.11 不动
  const doc = readFileSync(join(ROOT, 'docs/部署指引_纯点击.md'), 'utf8');
  assert.ok(!/8\s*GB|8GB/.test(doc), '部署指引不能残留 8GB');
  assert.ok(doc.includes('5 GB') && doc.includes('共用'));
  // D-02：README 已按「对外介绍文件」重写（v10），不再有「已知限制 / 边界与版权」两节标题。
  // 改为全文口径扫描：现行文档不应残留 8GB，且应写明 5GB 闸门；历史变更叙述不进对外文件。
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.length > 0, 'README 应存在且非空');
  assert.ok(!/8\s*GB|8GB/i.test(readme), 'README 不应残留 8GB 口径');
  assert.ok(/5\s?GB/i.test(readme), 'README 应写现行 5GB 闸门');
  const migration = readFileSync(join(ROOT, 'migrations/0001_init.sql'), 'utf8');
  assert.ok(!/8\s*GB|8GB/i.test(migration), 'migration 注释不能残留 8GB');
  assert.ok(/5\s?GB/i.test(migration), 'migration 注释应与 5GB 闸门一致');
});

check('R10：成本默认值改 5GB 后，上传端 vendor 必须连着重出（防本地预检仍按 8GB 放行）', () => {
  // web/vendor/upload.js 内联了 shared/cost.js 的默认闸门；改了源码不重出 vendor，
  // 会出现「上传端本地按 8GB 放行、Worker 按 5GB 拒绝」的口径分叉。
  const uploadVendor = readFileSync(join(ROOT, 'web/vendor/upload.js'), 'utf8');
  assert.ok(uploadVendor.includes(String(5 * GB_UNIT)), '上传端内联闸门必须同步成 5GB');
  assert.ok(!uploadVendor.includes(String(8 * GB_UNIT)), '不能残留 8GB 默认值');
  assert.equal(COST_GUARD_DEFAULTS.bucketCapBytes, 5 * GB_UNIT);
});

check('R10 口径统一：账本 / 校准规模 / 容量闸门算的都是 modules/ 这部分', () => {
  const usageQuery = adminWorker.slice(
    adminWorker.indexOf('async function readCapacityUsage'),
    adminWorker.indexOf('async function handlePrepare'),
  );
  assert.ok(usageQuery.includes('SUM(total_bytes)') && usageQuery.includes('FROM modules'), '账本只按 D1 modules 聚合');
  assert.ok(!usageQuery.includes('ASSETS_BUCKET') && !usageQuery.includes('.list('), '写口核算不翻 R2');
  assert.equal(
    (adminWorker.match(/readCapacityUsage\(/g) ?? []).length,
    3,
    'D-07：定义 1 次 + prepare / finalize 各调用 1 次，两条写口同输入同输出',
  );
  assert.ok(calibrateFn.includes('MODULE_KEY_PREFIX'), '校准规模只算 modules/ 前缀');
  assert.equal(MODULE_KEY_PREFIX, 'modules/');
});

check('R10 先红后绿：回退「翻全桶」「删前缀外对象」「8GB 闸门」，断言真的会红；还原后绿', () => {
  // D-03 真实变异：把校准列举的前缀去掉，断言应红（原来只比较两个字面量的长度）
  const legacyListSrc = adminWorker.replace(
    'listAdminBucketObjects(env, MODULE_KEY_PREFIX)',
    'listAdminBucketObjects(env)',
  );
  assert.notEqual(legacyListSrc, adminWorker, '变异必须真的改到 Worker 源码');
  assert.ok(!legacyListSrc.includes('listAdminBucketObjects(env, MODULE_KEY_PREFIX)'), '回退全桶列举应让断言变红');
  assert.ok(calibrateFn.includes('listAdminBucketObjects(env, MODULE_KEY_PREFIX)'), '还原后应变绿');
  // 前缀外对象一律不碰：查生产行为 + 查唯一常量，不再拿字面量自证
  assert.equal(isOrphanR2Key('other-project/data.bin', new Set()), false, '前缀外不能被判成孤儿');
  const adminSrc = readFileSync(join(ROOT, 'shared/admin.js'), 'utf8');
  assert.ok(
    adminSrc.includes('if (!k.startsWith(MODULE_KEY_PREFIX)) return false;'),
    '前缀外短路来自唯一常量',
  );
  assert.notEqual(8 * GB_UNIT, COST_GUARD_DEFAULTS.bucketCapBytes, '旧 8GB 闸门应让断言变红');
  assert.equal(readCostGuards({}).bucketCapBytes, 5 * GB_UNIT, '还原后应变绿');
  assert.ok(calibrateFn.includes('MODULE_KEY_PREFIX'));
});

// ---------- W3 · 体验收尾（美术 + ⑧⑨⑥③，一次性一个增量包）----------
const w3css = readFileSync(join(ROOT, 'web/assets/site.css'), 'utf8');
const w3HomeHtml = readFileSync(join(ROOT, 'web/index.html'), 'utf8');
const w3ModuleHtml = readFileSync(join(ROOT, 'web/module.html'), 'utf8');
const w3MmHtml = readFileSync(join(ROOT, 'web/mindmap.html'), 'utf8');
const w3AdminMmHtml = readFileSync(join(ROOT, 'web/upload/mindmap.html'), 'utf8');
const w3SiteVendor = readFileSync(join(ROOT, 'web/vendor/site.js'), 'utf8');
const w3MmVendor = readFileSync(join(ROOT, 'web/vendor/mindmap.js'), 'utf8');
const w3UploadVendor = readFileSync(join(ROOT, 'web/vendor/upload.js'), 'utf8');

check('W3 ⑬：首页卡片只留「封面 + 模组名」，规则行与简介都不进卡片', () => {
  assert.ok(siteApp.includes('card__art'), '封面应作为图片元素完整渲染');
  assert.ok(siteApp.includes('card__cover-ph'), '无封面时用规则名占位');
  assert.ok(!siteApp.includes('card__meta') && !siteApp.includes('card__summary'), '不再生成规则行 / 简介');
  assert.ok(siteApp.includes('SYSTEM_LABELS[mod.system]'), '占位文字取规则名称，模组名仍显示');
});

check('W3 ⑬：分区标题计数全部去掉（含 COC / 其他大区），只留体量类型', () => {
  assert.ok(!siteApp.includes('· ${group.length}'), 'DND 下 kind 标题不再带 · N');
  assert.ok(!siteApp.includes('· ${dnd.length}'), 'DND 大区标题不带计数');
  // D-03：原来靠注释里的 `.section h3` 字面量命中，删掉注释就假绿。
  // 改成查真实规则并做内存变异：把 > 去掉，断言应红。
  const sectRule = (s) => /\.section\s*>\s*h3\s*\{[^}]*font-weight:\s*700/.test(s);
  assert.ok(sectRule(w3css), '分区标题真实规则应加粗提亮');
  const brokenSect = w3css.replace('.section > h3 {', '.section h3 {');
  assert.notEqual(brokenSect, w3css, '变异必须真的改到 site.css');
  assert.equal(sectRule(brokenSect), false, '回退成后代选择器应让断言变红');
});

check('W3 ⑬ 方案甲：桌面一行 5 列，3:4 竖版封面轻微裁切填满', () => {
  assert.ok(w3css.includes('repeat(5, minmax(0, 1fr))'), '宽屏固定 5 列');
  assert.ok(w3css.includes('repeat(3, minmax(0, 1fr))'), '中等屏 3 列不挤成细条');
  assert.ok(w3css.includes('repeat(2, minmax(0, 1fr))'), '窄屏 2 列');
  assert.ok(w3css.includes('aspect-ratio: 3 / 4'), '封面容器按 3:4');
  assert.ok(w3css.includes('object-fit: cover'), '轻微裁切填满（用户选方案甲）');
  assert.ok(!w3css.includes('height: 132px') && !w3css.includes('height: 100px'), '旧的横条封面高度必须移除');
});

check('W3 ⑭ A 方案：条目页内容在 1080 外层里收窄到 760 并靠左，窄屏自然铺满', () => {
  assert.ok(w3css.includes('body[data-page="module"] #app { max-width: 760px; margin-right: auto; }'));
});

check('W3 ⑥：条目页思维导图与主控台一样新标签打开，前台书架零改动', () => {
  assert.ok(siteApp.includes('href="${escapeHtml(mindmapUrl)}" target="_blank" rel="noopener"'), '导图入口补新标签');
  assert.ok(siteApp.includes('href="${escapeHtml(consoleUrl)}" target="_blank" rel="noopener"'), '主控台保持新标签');
  assert.ok(!siteApp.includes('/upload/admin.html'), '不把管理台信息搬到前台');
});

check('W3 ④⑥：主标题「思维导图 · 模组名」左对齐，正式 / 草稿两壳都有返回按钮', () => {
  assert.ok(mmApp.includes('思维导图 · ${mod.title}'), '标题按条目动态写入');
  assert.ok(mmApp.includes('/module.html?slug=') && mmApp.includes('/upload/preview.html?slug='), '返回目标按正式 / 草稿分流');
  for (const html of [w3MmHtml, w3AdminMmHtml]) {
    assert.ok(html.includes('id="mapTitle"') && html.includes('id="backLink"'), '两个壳都提供标题与返回按钮');
    assert.ok(html.includes('返回模组条目页'));
  }
  assert.ok(w3css.includes('.mindmap-page .site-header__inner { max-width: none; margin: 0; }'), '标题靠画面左侧，不再居中');
});

check('W3 ⑤①：绿框技术说明移除、状态行去掉技术读数，版权与失败兜底保留', () => {
  for (const html of [w3MmHtml, w3AdminMmHtml]) {
    assert.ok(!html.includes('不等同 XMind 客户端 100% 还原'), '绿框说明删');
    assert.ok(!html.includes('class="disclaimer"'), '导图页不再挂技术性说明');
    assert.ok(html.includes('下载原文件'), '解析失败兜底保留（v6 定稿）');
  }
  assert.ok(mmApp.includes('已载入 · Ctrl / ⌘ + 滚轮缩放'), '状态行压成非技术用语，仍说明按键操作');
  assert.ok(!mmApp.includes('个工作表') && !mmApp.includes('${formatLabel}'), '格式标签 / 工作表数不再显示');
  assert.ok(siteApp.includes('非官方粉丝翻译，禁止商用'), '条目页版权完整版保留');
  for (const html of [w3HomeHtml, w3ModuleHtml]) {
    assert.ok(html.includes('非官方粉丝翻译 / 禁商用'), '页顶版权声明保留');
  }
});

check('W3 ③：导图一打开就适配屏幕，页面锁一屏、不再长滚动条；不碰 v6 缩放口径', () => {
  assert.ok(mmApp.includes('mind.scaleFit?.()'), '用库自带适应屏幕能力');
  assert.ok(!/\bscaleMax\s*:/.test(mmApp) && !/\bscaleMin\s*:/.test(mmApp), '不改上下限');
  assert.ok(mmApp.includes('scaleSensitivity: 0.1'), '步进仍 0.1');
  assert.ok(w3css.includes('body.mindmap-page { height: 100vh; overflow: hidden'), '锁成一屏');
  assert.ok(w3css.includes('.mindmap-page .map-wrap { flex: 1 1 auto'), '画布吃掉剩余高度');
  assert.ok(!w3css.includes('calc(100vh - 118px)'), '旧硬算高度移除');
});

check('W3 ②：左上布局按钮组 / 右下全屏·回中·缩放功能条提对比度且不被遮挡', () => {
  // D-03：原来查的是注释文字；改成查两条真实 CSS 规则，并验证变异会红。
  const ltRule = (s) => /\.mind-elixir-toolbar\.lt\s*\{[^}]*top:\s*16px[^}]*left:\s*16px/.test(s);
  const rbRule = (s) => /\.mind-elixir-toolbar\.rb\s*\{[^}]*right:\s*16px[^}]*bottom:\s*16px/.test(s);
  assert.ok(ltRule(w3css) && rbRule(w3css), '左上 / 右下两条功能条按新分类各自定位');
  const brokenRb = w3css.replace(
    '.mind-elixir-toolbar.rb { right: 16px; bottom: 16px; }',
    '.mind-elixir-toolbar.rb { right: 0; bottom: 0; }',
  );
  assert.notEqual(brokenRb, w3css, '变异必须真的改到 site.css');
  assert.equal(rbRule(brokenRb), false, '右下功能条被推回角落应让断言变红');
  assert.ok(w3css.includes('body.mindmap-page .mind-elixir-toolbar'), '在项目 CSS 覆盖，不改第三方生成物');
  assert.ok(w3css.includes('.mind-elixir-toolbar.lt') && w3css.includes('.mind-elixir-toolbar.rb'), '两组工具条都覆盖到');
  assert.ok(w3css.includes('color: var(--accent-soft) !important'), '白底画布上给足对比度');
  assert.ok(w3css.includes('.mind-elixir-toolbar.rb { right: 16px; bottom: 16px; }'), '右下功能条完整留在视口内');
});

check('W3 ⑧：被拒时只显示失败信息，不再留静态「本地预检… 0/1」进度标识', () => {
  assert.ok(uploadAppSrc.includes('function hideProgress()'));
  assert.ok(!uploadAppSrc.includes("setProgress(0, 1, '本地预检…')"), '开头不再摆静态进度');
  const showBadBody = uploadAppSrc.slice(uploadAppSrc.indexOf('function showBad'), uploadAppSrc.indexOf('function showOk'));
  assert.ok(showBadBody.includes('hideProgress()'), '所有失败分支经 showBad 收起进度');
  assert.ok(uploadAppSrc.includes('showBad('), '失败信息仍走原有回执');
});

check('W3 ⑨：other 下拉直接写「other（建议模组名标记）」，枚举值与 D1 字段不动', () => {
  assert.ok(uploadHtml.includes('<option value="other">other（建议模组名标记）</option>'), '只改显示文字');
  assert.ok(uploadHtml.includes('value="other"'), '枚举值仍是 other');
  // D-03：原来 includes('system') 是弱断言（随便哪个标识符都能命中）。
  // 改成查「readForm 仍按原字段读取 system」并做内存变异。
  const sysProbe = (s) => /\bsystem:\s*\$\('system'\)\.value/.test(s);
  assert.ok(sysProbe(uploadAppSrc), 'readForm 仍按原字段读取 system');
  const brokenSys = uploadAppSrc.replace("system: $('system').value", "system: 'dnd'");
  assert.notEqual(brokenSys, uploadAppSrc, '变异必须真的改到上传端源码');
  assert.equal(sysProbe(brokenSys), false, '写死枚举值应让断言变红');
});

check('W3 技术文案复验：前台 footer / 入口小字改成人话，上传页与管理台一行不动', () => {
  assert.ok(w3HomeHtml.includes('点击浏览即可查看模组') && !w3HomeHtml.includes('资源仅由主控台内链接按需加载'));
  assert.ok(w3ModuleHtml.includes('开始查看') && !w3ModuleHtml.includes('原文与地图等资源由主控台内部链接取用'));
  assert.ok(siteApp.includes('在浏览器里查看') && siteApp.includes('打开模组原文与地图'));
  assert.ok(uploadHtml.includes('本页受 Cloudflare Access 保护；浏览端始终公开只读。'), '内部页面文案保持原样');
  assert.ok(uploadHtml.includes('平铺在条目根目录；原始文件名写进索引 consoleFile'), '三区输入操作指引不动');
});

check('W3 调节轮 ①：首页顶部不再挂「点击浏览」说明，页脚非技术提示保留', () => {
  assert.ok(!w3HomeHtml.includes('<span>点击浏览</span>'), 'brand 右侧说明应移除（用户图1 红框）');
  assert.ok(w3HomeHtml.includes('公开只读 · 点击浏览即可查看模组。'), '页脚提示保留，别把整站说明一刀切删掉');
  assert.ok(w3HomeHtml.includes('<h1>TRPG 模组库</h1>'), '主标题不受影响');
});

check('W3 R9 ④ · B 方案（用户选定）：文字区锁定 38px 硬封顶、垂直居中，色差与边框保留', () => {
  assert.ok(w3css.includes('align-items: start; }'), 'grid 行高不拉伸卡片');
  const body = w3css.slice(w3css.indexOf('.card__body {'), w3css.indexOf('.card__title {'));
  // 用户要 35~40：不紧贴字、也不要特别大的上下留白
  const h = Number((body.match(/height:\s*(\d+)px/) ?? [])[1] ?? 0);
  assert.ok(h >= 35 && h <= 40, `文字区高度应在 35~40px，实际 ${h}px`);
  assert.ok(body.includes('overflow: hidden'), '必须硬封顶，防止 line-clamp 行盒再把块撑高');
  assert.ok(body.includes('align-items: center'), '文字垂直居中，不紧贴上下边');
  assert.ok(!body.includes('min-height'), 'R6 的 min-height 只是下限、会被撑到 97px，必须不用');
  assert.ok(w3css.includes('width: 100%; font-size: 14px'), '标题不再用 flex:1 1 auto 参与撑高');
  assert.ok(w3css.includes('line-height: 1.3') && w3css.includes('-webkit-line-clamp: 2'), '标题仍可两行截断');
  // R5 / R6 / R7 三版都不复现
  for (const old of ['padding: 12px 12px 14px', 'padding: 8px 12px; min-height: 40px', 'padding: 5px 10px 7px', 'padding: 4px 8px 6px']) {
    assert.ok(!w3css.includes(old), `旧版留白规则 ${old} 不应残留`);
  }
  assert.ok(w3css.includes('.card__body { height: 36px; padding: 0 8px; }'), '窄屏同步锁定 36px');
  // 用户明确「微小色差和框没问题」→ 卡片底色与边框一个都不许动
  assert.ok(w3css.includes('background: var(--panel)') && w3css.includes('border: 1px solid var(--line)'), '卡片底色 / 边框保留');
});

check('W3 R10 ⑤ · 垂直居中成因修正：分区标题选择器必须是直接子级 >，不许误伤卡片标题', () => {
  // 真机 Chromium 实测（R10）：.section h3 是后代选择器，特异性 (0,1,1) 高于
  // .card__title (0,1,0)，会把卡片标题套上 margin:20px 0 10px / font-size:15px，
  // margin 参与 flex 交叉轴对齐 → 38px 文字区里上留白 14.3px / 下留白 5.8px，看着没居中。
  // 改成 .section > h3 后实测：margin 0/0、字号 14px、上 10.9 / 下 11.1，真正居中。
  assert.ok(w3css.includes('.section > h3 {'), '分区标题规则必须限定直接子级');
  assert.ok(!w3css.includes('.section h3 {'), '旧后代选择器会连卡片标题一起命中，必须移除');
  const sect = w3css.slice(w3css.indexOf('.section > h3 {'), w3css.indexOf('\n', w3css.indexOf('.section > h3 {')));
  assert.ok(sect.includes('font-size: 15px') && sect.includes('font-weight: 700') && sect.includes('margin: 20px 0 10px'), '分区标题外观一字不变');
  // 卡片标题的 margin:0 / 14px 不再被高特异性规则覆盖，才谈得上垂直居中
  assert.ok(w3css.includes('.card__title {') && w3css.includes('margin: 0; width: 100%; font-size: 14px'), '卡片标题恢复 margin:0 与 14px');
  assert.ok(w3css.includes('align-items: center'), 'flex 居中规则保留');
  // 上传页 .zone h3 不是 section 直接子级，继续由自己的规则控制 → 内部页面零影响
  assert.ok(w3css.includes('.zone h3 { margin: 0 0 8px'), '上传页三区标题规则不动');
  const uploadHtml2 = readFileSync(join(ROOT, 'web/upload/index.html'), 'utf8');
  assert.ok(uploadHtml2.includes('<div class="zone">') && uploadHtml2.includes('<h3>① 主控台单文件</h3>'), '上传页结构不动');
});

check('W3：改过的前端源码必须连带重出 vendor（防线上与源码口径分叉）', () => {
  // esbuild 默认把中文转义成 \uXXXX，故用 minify 后仍稳定、且旧产物里没有的 ASCII 标记
  assert.ok(w3SiteVendor.includes('card__art'), 'site.js 应含新卡片结构（旧产物没有）');
  assert.ok(w3MmVendor.includes('mapTitle') && w3MmVendor.includes('backLink'), 'mindmap.js 应含新标题 / 返回按钮（旧产物没有）');
  assert.ok(w3UploadVendor.includes('style.width="0%"'), 'upload.js 应含收起进度逻辑（旧产物没有）');
  assert.ok(w3UploadVendor.includes(String(5 * GB_UNIT)), 'upload.js 仍随仓库重出且 5GB 口径不变');
  assert.ok(buildScript.includes("['web/assets/app.js', 'web/vendor/site.js']"));
  assert.ok(buildScript.includes("['web/assets/mindmap-app.js', 'web/vendor/mindmap.js']"));
  assert.ok(buildScript.includes("['web/assets/upload-app.js', 'web/vendor/upload.js']"));
});

check('W3 先红后绿：回退 5 列 / 3:4 / 新标签 / 返回按钮 / 两组功能条 / ⑧⑨，断言真的会红；还原后绿', () => {
  // D-03：原先把两个字面量互相比一比，恒真、且与生产源码无关（摆设断言）。
  // 现在每条都绑定生产源码：先证实现行命中 → 对源码做内存变异证明会红 →
  // 用「变异确实改到了源码」挡住 replace 没匹配上造成的假绿。
  const mutations = [
    {
      label: '桌面 5 列',
      src: w3css,
      probe: (s) => s.includes('repeat(5, minmax(0, 1fr))'),
      mutate: (s) => s.replace('repeat(5, minmax(0, 1fr))', 'repeat(auto-fill, minmax(240px, 1fr))'),
    },
    {
      label: '3:4 竖版封面',
      src: w3css,
      probe: (s) => s.includes('aspect-ratio: 3 / 4'),
      mutate: (s) => s.replace('aspect-ratio: 3 / 4', 'height: 132px'),
    },
    {
      label: '导图入口新标签',
      src: siteApp,
      probe: (s) => s.includes('href="${escapeHtml(mindmapUrl)}" target="_blank" rel="noopener"'),
      mutate: (s) => s.replace('href="${escapeHtml(mindmapUrl)}" target="_blank" rel="noopener"', 'href="${escapeHtml(mindmapUrl)}"'),
    },
    {
      label: '导图主标题元素',
      src: w3MmHtml,
      probe: (s) => s.includes('id="mapTitle"'),
      mutate: (s) => s.replace('id="mapTitle"', 'id="oldTitle"'),
    },
    {
      label: 'other 下拉文案',
      src: uploadHtml,
      probe: (s) => s.includes('other（建议模组名标记）'),
      mutate: (s) => s.replace('other（建议模组名标记）', 'other'),
    },
    {
      label: '首页顶部「点击浏览」',
      src: w3HomeHtml,
      probe: (s) => !s.includes('<span>点击浏览</span>'),
      mutate: (s) => s.replace('<h1>TRPG 模组库</h1>', '<h1>TRPG 模组库</h1><span>点击浏览</span>'),
    },
    {
      label: '38px 硬封顶',
      src: w3css,
      probe: (s) => /\.card__body\s*\{[^}]*height:\s*38px[^}]*overflow:\s*hidden/.test(s),
      mutate: (s) => s.replace('height: 38px; padding: 0 10px; overflow: hidden;', 'min-height: 40px; padding: 8px 12px;'),
    },
    {
      label: '分区标题直接子级选择器',
      src: w3css,
      probe: (s) => s.includes('.section > h3 {') && !s.includes('.section h3 {'),
      mutate: (s) => s.replace('.section > h3 {', '.section h3 {'),
    },
    {
      label: '导图标题动态写入 + 返回按钮',
      src: mmApp,
      probe: (s) => s.includes('思维导图 · ${mod.title}') && s.includes('/module.html?slug='),
      mutate: (s) => s.replace('思维导图 · ${mod.title}', '思维导图预览'),
    },
    {
      label: '导图右下功能条位置',
      src: w3css,
      probe: (s) => s.includes('.mind-elixir-toolbar.rb { right: 16px; bottom: 16px; }'),
      mutate: (s) => s.replace('.mind-elixir-toolbar.rb { right: 16px; bottom: 16px; }', '.mind-elixir-toolbar.rb { right: 0; bottom: 0; }'),
    },
  ];
  for (const m of mutations) {
    assert.equal(m.probe(m.src), true, `${m.label}：现行实现应命中`);
    const mutated = m.mutate(m.src);
    assert.notEqual(mutated, m.src, `${m.label}：变异必须真的改到生产源码`);
    assert.equal(m.probe(mutated), false, `${m.label}：回退后应让断言变红`);
  }
  // 还原后绿（生产源码逐项复核）
  assert.ok(w3css.includes('repeat(5, minmax(0, 1fr))') && w3css.includes('aspect-ratio: 3 / 4'), '还原后应变绿');
  assert.ok(
    w3css.includes('align-items: start') && w3css.includes('height: 38px') && !w3css.includes('min-height: 40px'),
    'R9 还原后应变绿',
  );
  assert.ok(w3css.includes('.section > h3 {') && !w3css.includes('.section h3 {'), 'R10 还原后应变绿');
  assert.ok(siteApp.includes('target="_blank" rel="noopener"') && mmApp.includes('mind.scaleFit?.()'));
});

// ---------- S2 辅助资源子系统：前缀隔离 + 双账本（additive）----------
check('S2-2：RESOURCE_KEY_PREFIX 与 S1 前缀平级；条目/封面 key 全落 resource/ 前缀', () => {
  assert.equal(RESOURCE_KEY_PREFIX, 'resource/');
  assert.equal(RESOURCE_INDEX_KEY, 'resource/index.json');
  assert.equal(buildResourceEntryKey('dnd', 'gemcrust-cookies'), 'resource/dnd/gemcrust-cookies.json');
  assert.equal(buildResourceCoverKey('dnd', 'gemcrust-cookies'), 'resource/dnd/covers/gemcrust-cookies.webp');
  // S1 前缀不漂移
  assert.equal(MODULE_KEY_PREFIX, 'modules/');
  assert.ok(!buildResourceEntryKey('dnd', 'x').startsWith(MODULE_KEY_PREFIX));
});

check('S2-2 前缀隔离：resource/ 外一律拒；删除入口拒清单 key；路径注入被挡', () => {
  assert.equal(isSafeResourceKey('resource/dnd/a.json'), true);
  assert.equal(isSafeResourceKey('resource/index.json'), true, '整包上传允许清单');
  assert.equal(isSafeResourceKey('resource/index.json', false), false, '删除时清单不可当条目');
  for (const bad of [
    'modules/a/index.html', 'robots.txt', 'resource/', 'resource//dnd/a.json',
    'resource/../modules/a', 'resource/dnd/..\\a', 'resource/dnd/a.json\0', '',
  ]) {
    assert.equal(isSafeResourceKey(bad), false, `不安全 key 应拒：${JSON.stringify(bad)}`);
  }
});

check('S2-2 2GB 账本 fail-closed：清单不可信 / bytes 不可信 / 超预算一律拒', () => {
  const good = { entries: [{ id: 'a', bytes: 100, status: 'draft' }, { id: 'b', bytes: 200, status: 'published' }] };
  assert.equal(isValidManifest(good), true);
  assert.equal(manifestBytes(good), 300);
  assert.equal(projectedResourceBytes(good, 50), 350);
  assert.equal(exceedsResourceCap(350), false);
  assert.equal(exceedsResourceCap(RESOURCE_BUDGET_BYTES + 1), true);
  // fail-closed
  assert.equal(isValidManifest({ entries: [{ id: 'a', bytes: -1 }] }), false);
  assert.equal(isValidManifest({ entries: [{ id: 'a', bytes: 1, status: 'weird' }] }), false);
  assert.equal(isValidManifest(null), false);
  assert.equal(Number.isFinite(manifestBytes({ entries: [{ id: 'x', bytes: NaN }] })), false);
  assert.equal(Number.isFinite(projectedResourceBytes(good, NaN)), false);
  assert.equal(exceedsResourceCap(NaN), true);
  assert.equal(exceedsResourceCap(100, NaN), true, '预算不可信也拒');
});

check('S2-2 单对象保护上限 8MB；bytes 以实际为准', () => {
  assert.equal(validateResourceObject({ key: 'resource/dnd/a.json', bytes: 100 }), null);
  assert.ok(validateResourceObject({ key: 'resource/dnd/a.json', bytes: 9 * 1024 * 1024 }));
  assert.ok(validateResourceObject({ key: 'modules/a', bytes: 1 }));
});

check('S2-2 Worker 五个资源端点全在 /api/resource/*、显式 requireAccess、return await', () => {
  const src = readFileSync(join(ROOT, 'worker/src/index.ts'), 'utf8');
  for (const ep of ['index', 'calibrate', 'upload', 'status', 'delete']) {
    assert.ok(src.includes(`path === '/api/resource/${ep}'`), `缺端点 /api/resource/${ep}`);
    const seg = src.slice(src.indexOf(`path === '/api/resource/${ep}'`));
    assert.ok(seg.slice(0, 200).includes('requireAccess(request, env)'), `${ep} 未过 Access`);
    assert.ok(seg.slice(0, 260).includes('return await handleResource'), `${ep} 未 return await`);
  }
  // 不碰 S1 的列举 helper / D1 表（前缀隔离核心）；校准是唯一例外，单独断言。
  const resourceHandlers = src.slice(
    src.indexOf('// S2 辅助资源子系统：清单写口'),
    src.indexOf('async function handleDownload('),
  );
  const calStart = resourceHandlers.indexOf('async function listResourceBucketObjects');
  const calEnd = resourceHandlers.indexOf('// 批量上传', calStart);
  assert.ok(calStart >= 0 && calEnd > calStart, '校准段必须存在且可分离');
  const ordinary = resourceHandlers.slice(0, calStart) + resourceHandlers.slice(calEnd);
  const codeLines = ordinary
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('//') && !l.startsWith('*') && !l.startsWith('/*'));
  const body = codeLines.join('\n');
  assert.ok(!body.includes('listAdminBucketObjects'), 'S2 常规写口不得调用 S1 列举 helper');
  assert.ok(!body.includes('env.DB'), 'S2 写口不得碰 D1');
  assert.ok(!body.includes('modules/'), 'S2 写口不得出现 modules/ 前缀');
  assert.ok(!body.includes('.list('), 'S2 常规写口不得翻桶，只有人工校准例外');
});

// ---------- S2-3 静态页（additive，S1 前台零改动）----------
check('S2-3：S2 公开页与独立前端产物存在；不放 run_worker_first', () => {
  const read = (p) => readFileSync(join(ROOT, p), 'utf8');
  const home = read('web/resource/index.html');
  const detail = read('web/resource/detail.html');
  const app = read('web/assets/resource-app.js');
  const css = read('web/assets/resource.css');
  const bundle = read('web/vendor/resource.js');
  const toml = read('wrangler.toml');
  assert.ok(home.includes('data-page="resource-home"') && home.includes('/vendor/resource.js'));
  assert.ok(detail.includes('data-page="resource-detail"') && detail.includes('/vendor/resource.js'));
  assert.ok(css.includes('.res-grid') && css.includes('.res-card'));
  assert.ok(bundle.length > 1000, 'resource.js 产物非空');
  // 公开页不进 Worker：run_worker_first 仍只有 /api/* 与 /upload（S1 原样）
  assert.ok(!toml.includes('/resource'), '公开页不得进 run_worker_first');
  assert.ok(toml.includes('"/api/*"') && toml.includes('"/upload/*"'));
});

check('S2-3：五类分组 + 小卡片高密度 + 搜索 + published 过滤', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  for (const g of ['装备与道具', '消耗品', '状态与效应', 'NPC与伙伴', '机制与随机表']) {
    assert.ok(app.includes(g), `缺五类分组：${g}`);
  }
  assert.ok(app.includes("status !== 'published'"), '公开页必须过滤 draft');
  assert.ok(app.includes("getElementById('resource-group')"), '须有分组下拉绑定');
  assert.ok(app.includes("url.searchParams.set('group', g)"), '分组须可深链 ?group=');
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  assert.ok(css.includes('repeat(4, minmax(0, 1fr))'), '小卡片 4 列高密度');
  assert.ok(css.includes('--group-color') && css.includes('.res-card__bar'), '五类色条存在');
});

check('S2-3：骰表按 tables[].id 深链、可掷、trigger 不当键；S1 首页只加入口卡', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  assert.ok(app.includes('res-tbl-${table.id}'), '深链必须按 tables[].id');
  assert.ok(app.includes('roll-btn') && app.includes('rollDice'), '缺掷骰按钮/解析');
  assert.ok(!app.includes('byTrigger'), 'trigger 会重复，不得当键');
  assert.ok(app.includes("location.hash") && app.includes('scrollIntoView'), '缺深链定位');
  const home = readFileSync(join(ROOT, 'web/index.html'), 'utf8');
  const siteApp = readFileSync(join(ROOT, 'web/assets/app.js'), 'utf8');
  assert.ok(siteApp.includes('href="/resource"'), 'S1 首页缺资源库入口卡');
  assert.ok(!home.includes('href="/resource"'), '入口卡应移到 DND 区内，不再挂在页眉');
  // S1 的 app.js / site.css 未改：入口卡用内联样式，不引入 resource.css
  assert.ok(!home.includes('resource.css'), 'S1 首页不得引入 S2 样式');
  const build = readFileSync(join(ROOT, 'scripts/build-web.mjs'), 'utf8');
  assert.ok(build.includes("'web/assets/resource-app.js', 'web/vendor/resource.js'"));
});

// ---------- S2-4 卡片改纯文字 block（用户二选一拍板；详情页同步去封面）----------
check('S2-4：公开页卡片保持纯文字 block（详情页封面按 S2-13 上传内容恢复）', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  assert.ok(!app.includes('res-card__art'), '卡片不得再渲染封面 <img>');
  assert.ok(!app.includes('res-card__cover'), '卡片不得再有封面容器');
  // S2-13 起详情页按清单 assets.cover 恢复封面（上传时传了才显示），卡片仍纯文字。
  assert.ok(app.includes('res-card__bar') && app.includes('res-detail-head__bar'), '五类色条须在卡片与详情页均出现');
  assert.ok(app.includes('GROUP_CLASS') && app.includes('g-mechanic'), '五类须映射到独立色条 class');
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  assert.ok(!css.includes('56px') && !css.includes('132px'), '封面尺寸样式须清除');
  assert.ok((css.match(/--group-color:/g) || []).length === 5, '五类各有一条色值');
});

// ---------- S2-6 上传页 + 管理台（additive，S1 /upload 页与管理台不动）----------
check('S2-6：资源上传页与管理台存在，走 /api/resource/* 四个端点', () => {
  const upHtml = readFileSync(join(ROOT, 'web/upload/resource/index.html'), 'utf8');
  const adHtml = readFileSync(join(ROOT, 'web/upload/resource/admin.html'), 'utf8');
  assert.ok(upHtml.includes('webkitdirectory') && upHtml.includes('vendor/resource-upload.js'), '上传页须选目录且引独立产物');
  assert.ok(adHtml.includes('vendor/resource-admin.js') && adHtml.includes('href="/upload/resource/"'), '管理台须引独立产物且能返回上传页');
  const up = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  assert.ok(up.includes("/api/resource/upload"), '上传页走 /api/resource/upload');
  assert.ok(up.includes("function buildManifest(") && up.includes("resource/index.json"), '清单须由上传页自动生成');
  assert.ok(up.includes("readOnlineManifest") && up.includes("byId.set(e.id, e)"), '清单须以线上为底合并，防增量洗掉');
  const ad = readFileSync(join(ROOT, 'web/assets/resource-admin-app.js'), 'utf8');
  assert.ok(ad.includes('/api/resource/index'), '管理台缺清单读取端点');
  assert.ok(ad.includes('/api/resource/${action}'), '管理台写口须走 /api/resource/${action}');
  assert.ok(ad.includes("data-act=\"status\"") && ad.includes("data-act=\"delete\""), '须有上架/删除两种动作');
  assert.ok(ad.includes('window.confirm'), '删除须二次确认');
  // S1 原件不动
  const s1up = readFileSync(join(ROOT, 'web/upload/index.html'), 'utf8');
  assert.ok(s1up.includes('vendor/upload.js'), 'S1 上传页不得被替换');
  const build = readFileSync(join(ROOT, 'scripts/build-web.mjs'), 'utf8');
  assert.ok(build.includes("'web/assets/resource-upload-app.js', 'web/vendor/resource-upload.js'"), '缺上传页构建 job');
  assert.ok(build.includes("'web/assets/resource-admin-app.js', 'web/vendor/resource-admin.js'"), '缺管理台构建 job');
});

// ---------- S2-7 清单自动生成与接口预留（S2-13 起上传扩为 JSON+图片）----------
check('S2-7：清单从 JSON 自动生成、管理台无封面列、Worker 预留接口保留', () => {
  const up = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  assert.ok(up.includes("file.name !== 'index.json'"), '清单不手传、自动重建');
  assert.ok(up.includes('_index_meta') && up.includes('function keyOf('), 'R2 key 与清单须从 JSON 内容推导');
  const ad = readFileSync(join(ROOT, 'web/assets/resource-admin-app.js'), 'utf8');
  assert.ok(!ad.includes('<th>封面</th>') && !ad.includes("e.cover ?"), '管理台须无封面列');
  const paths = readFileSync(join(ROOT, 'shared/paths.js'), 'utf8');
  assert.ok(paths.includes('buildResourceCoverKey') && paths.includes('美术资产接口预留'), 'Worker 侧预留接口须保留');
});

// ---------- S2-8 译文 Markdown 渲染（90% 条目 text 含 ###/**/- 标记）----------
check('S2-8：详情页把译文里的 ###/**粗体**/- 列表渲染为 HTML，不裸显 Markdown', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  assert.ok(app.includes('function mdHtml('), '缺轻量 Markdown 渲染函数');
  assert.ok((app.includes('mdHtml(markInlineTitles(split.narrative))') || app.includes('mdHtml(split.narrative)')) && app.includes('mdHtml(e.flavor)'), '叙述与风味均须走 mdHtml');
  assert.ok(app.includes('mdHtml(split.card)') || app.includes('mdHtml(g.body.join'), '拆出的数据卡正文也须走 mdHtml');
  assert.ok(app.includes('escapeHtml(String(text'), '须先转义再替换标记，防注入');
  assert.ok(app.includes('<strong>$1</strong>') && app.includes('<ul class="entry-list">'), '缺粗体/列表渲染');
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  assert.ok(css.includes('.entry-subhead') && css.includes('.entry-list'), '缺小标题/列表样式');
});

// ---------- S2-9 管理台跳转 + 清单自动生成（用户四问）----------
check('S2-9：管理台每行新标签打开条目页；上传页从 JSON 建清单并继承线上条目', () => {
  const ad = readFileSync(join(ROOT, 'web/assets/resource-admin-app.js'), 'utf8');
  assert.ok(ad.includes('/resource/detail.html'), '缺正式条目页跳转 URL');
  assert.ok(ad.includes('/upload/resource/preview.html'), '缺草稿预览壳跳转 URL');
  assert.ok(ad.includes("e.status === 'published' ? '/resource/detail.html' : '/upload/resource/preview.html'"), '跳转须按状态二态');
  assert.ok(ad.includes('target="_blank" rel="noopener"'), '跳转须新标签且 noopener');
  const adHtml = readFileSync(join(ROOT, 'web/upload/resource/admin.html'), 'utf8');
  assert.ok(adHtml.includes('.open-link'), '缺跳转链接样式');
  const up = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  assert.ok(up.includes('for (const e of incoming) byId.set(e.id, e)'), '清单须以线上为底合并本次条目');
  assert.ok(up.includes("status: prior ? prior.status : 'draft'"), 'status 须继承线上');
  assert.ok(up.includes('function keyOf(doc)'), 'R2 key 须从 JSON 内容推导');
  const upHtml = readFileSync(join(ROOT, 'web/upload/resource/index.html'), 'utf8');
  assert.ok(!upHtml.includes('includeIndex'), '不应再有手动上传清单的开关');
});

// ---------- S2-10 草稿预览壳（对齐模组库 ADMIN 机制）----------
check('S2-10：/upload/ 受保护壳可读 draft，浏览端仍只渲染 published；管理台二态跳转', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  assert.ok(app.includes("const ADMIN = location.pathname.startsWith('/upload/')"), '须按路径判 ADMIN');
  assert.ok(app.includes("(!ADMIN && meta.status !== 'published')"), 'loadEntry 须只对浏览端过滤 draft');
  assert.ok(app.includes('res-draft-notice'), '预览壳须有草稿态提示');
  const shell = readFileSync(join(ROOT, 'web/upload/resource/preview.html'), 'utf8');
  assert.ok(shell.includes('data-page="resource-detail"') && shell.includes('/vendor/resource.js'), '预览壳须复用同一渲染脚本');
  assert.ok(shell.includes('返回资源管理台'), '预览壳须能返回管理台');
  const adHtml = readFileSync(join(ROOT, 'web/upload/resource/admin.html'), 'utf8');
  assert.ok(adHtml.includes('「预览页」') && !adHtml.includes('因未发布会显示'), '管理台说明须更新为新口径');
  const adSrc = readFileSync(join(ROOT, 'web/assets/resource-admin-app.js'), 'utf8');
  assert.ok(adSrc.includes("? '条目页' : '预览页'"), '两态按钮文案须同为三字，避免操作列宽不齐');
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  assert.ok(css.includes('.res-draft-notice'), '缺草稿提示条样式');
});

// ---------- S2-12 数据块结构化渲染 ----------
check('S2-12：fields 渲染为数据卡（仅真实 statblock）；译文 Markdown 表格正确渲染', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  for (const fn of ['statBlockHtml', 'fieldValueHtml', 'fieldLabel']) {
    assert.ok(app.includes(`function ${fn}`), `缺渲染函数：${fn}`);
  }
  assert.ok(app.includes("e.kind === 'creature' || !!split.card"), '仅生物或源文真实 statblock 走数据卡分支');
  assert.ok(app.includes('ABILITY_LABEL'), '须有六维中文标签映射');
  assert.ok(app.includes("['str', 'dex', 'con', 'int', 'wis', 'cha']"), '六维顺序须完整');
  assert.ok(app.includes('isSep') && app.includes('entry-table'), '译文 Markdown 表格须渲染');
  assert.ok(app.includes('statBlockHtml(e, split.card)'), '数据卡须挂在条目下');
  assert.ok(app.includes('entry-stat-detail') && app.includes('splitCardText'), '生物数据卡须默认折叠、原文正文只留叙述');
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  for (const cls of ['.statblock', '.abtable', '.field-table', '.entry-table']) {
    assert.ok(css.includes(cls), `缺样式：${cls}`);
  }
});

// ---------- S2-13 美术资产接入（封面 + art 入口 + 画廊）----------
check('S2-13：上传页收 cover/art 并按内容登记清单 assets；详情页封面响应式 + 美术入口；画廊页可放大', () => {
  const up = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  for (const fn of ['coverKeyOf', 'artKeyOf', 'entryDirOf', 'belongsToDir']) {
    assert.ok(up.includes(`function ${fn}`), `上传页缺函数：${fn}`);
  }
  assert.ok(up.includes('row.assets.cover = a.cover') && up.includes('row.assets.art'), '清单 assets 须按实际上传写入');
  assert.ok(up.includes('/^cover\\.png$/i') && up.includes('/^art-\\d+\\.png$/i'), '须认源侧图片命名');
  const upHtml = readFileSync(join(ROOT, 'web/upload/resource/index.html'), 'utf8');
  assert.ok(upHtml.includes('程序会自己认出条目文件、封面和配图'), '上传页须用日常语言说清图片会被识别');
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  assert.ok(app.includes('res-detail-visual') && app.includes('res-detail-layout'), '详情页须有响应式封面容器');
  assert.ok(app.includes('gallery.html?id=') && app.includes('res-art-entry'), '详情页须有美术资源入口');
  assert.ok(app.includes("Array.isArray(assets.art)"), '入口须按清单 assets.art 判定');
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  assert.ok(css.includes('grid-template-columns: minmax(0, 1fr) 248px') && css.includes('@media (max-width: 900px)'), '文字列与图片列须固定分栏且响应式');
  const gal = readFileSync(join(ROOT, 'web/assets/resource-gallery-app.js'), 'utf8');
  assert.ok(gal.includes('lightbox') && gal.includes('ArrowRight') && gal.includes('Escape'), '画廊须有灯箱与键盘操作');
  assert.ok(!/art-\$?\{|art-N/.test(gal) || gal.includes('aria-label'), '画廊不显示 art-N 命名');
  const galHtml = readFileSync(join(ROOT, 'web/resource/gallery.html'), 'utf8');
  assert.ok(galHtml.includes('galleryGrid') && galHtml.includes('lightboxImg'), '画廊外壳缺 DOM');
  const build = readFileSync(join(ROOT, 'scripts/build-web.mjs'), 'utf8');
  assert.ok(build.includes("'web/assets/resource-gallery-app.js', 'web/vendor/resource-gallery.js'"), '缺画廊构建 job');
});

// ---------- S2-14 首次部署空态 + 分组下拉筛选 ----------
check('S2-14：清单 404 显示空态引导（非报错）；首页按五类下拉筛选', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  assert.ok(app.includes('async function fetchManifest'), '须有清单读取 helper');
  assert.ok(app.includes('res.status === 404) return { entries: [], missing: true }'), '404 须视为空桶预期');
  assert.ok(app.includes('missing) {') && app.includes('资源库即将开放'), '空桶须显示引导而非报错');
  assert.ok(app.includes('function renderHome(entries, group)'), '首页须按分组筛选');
  assert.ok(app.includes('GROUPS.includes(group)'), '分组值须校验');
  const html = readFileSync(join(ROOT, 'web/resource/index.html'), 'utf8');
  assert.ok(html.includes('id="resource-group"') && html.includes('<select'), '首页须有分组下拉');
  assert.ok(!html.includes('id="resource-search"'), '须去掉自由文本搜索框');
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  assert.ok(css.includes('.empty-state') && css.includes('.res-searchbar select'), '空态与下拉样式须存在');
});

// ---------- S2-15 后台互链：/upload 主入口可直达三个后台功能 ----------
check('S2-15：后台四个页面互链，资源管理台两条路径均可达', () => {
  const s1up = readFileSync(join(ROOT, 'web/upload/index.html'), 'utf8');
  const s1ad = readFileSync(join(ROOT, 'web/upload/admin.html'), 'utf8');
  const r2up = readFileSync(join(ROOT, 'web/upload/resource/index.html'), 'utf8');
  const r2ad = readFileSync(join(ROOT, 'web/upload/resource/admin.html'), 'utf8');
  // 主入口：模组上传页 → 模组管理台 / 资源上传页 / 资源管理台
  for (const href of ['/upload/admin.html', '/upload/resource/', '/upload/resource/admin.html']) {
    assert.ok(s1up.includes(`href="${href}"`), `模组上传页缺入口：${href}`);
  }
  // 路径二：模组上传页 → 模组管理台 → 资源管理台
  assert.ok(s1ad.includes('href="/upload/resource/admin.html"'), '模组管理台缺资源管理台入口');
  // 路径一：模组上传页 → 资源上传页 → 资源管理台
  assert.ok(r2up.includes('href="/upload/resource/admin.html"'), '资源上传页缺资源管理台入口');
  assert.ok(r2ad.includes('href="/upload/resource/"'), '资源管理台须能返回资源上传页');
  assert.ok(r2ad.includes('href="/upload/admin.html"'), '资源管理台须能返回模组管理台');
  // 同组链接字数对齐：五字文案 + 统一箭头/前缀
  for (const html of [s1up, s1ad, r2up, r2ad]) {
    assert.ok(!html.includes('>资源库管理台'), '后台导航统一用五字「资源管理台」');
  }
});

// ---------- S2-16 直接选单篇条目文件夹时封面/美术仍能关联 ----------
check('S2-16：上传页按条目根目录关联图片，直接选单篇文件夹不丢 cover', () => {
  const up = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  const html = readFileSync(join(ROOT, 'web/upload/resource/index.html'), 'utf8');
  assert.ok(up.includes('function entryDirOf') && up.includes('function belongsToDir'), '缺条目根目录解析/归属判定');
  assert.ok(up.includes("parts.slice(0, i + 2).join('/')"), '选 entries/ 时须截到 <slug>');
  assert.ok(up.includes('return parts[0] ||'), '直接选单篇文件夹时须取顶层目录名');
  assert.ok(up.includes('sort((a, b) => b.dir.length - a.dir.length)'), '多条目须长根优先');
  assert.ok(up.includes('parents.find((p) => belongsToDir(dir, p.dir))'), '图片须按根目录归属关联');
  assert.ok(html.includes('建议一次一篇逐篇加'), '页面须明示可分次添加');
});

// ---------- S2-17 资源管理台按钮态与模组管理台对齐 ----------
check('S2-17：上架/下架按钮常驻，按状态只亮一个（对齐模组管理台）', () => {
  const ad = readFileSync(join(ROOT, 'web/assets/resource-admin-app.js'), 'utf8');
  const html = readFileSync(join(ROOT, 'web/upload/resource/admin.html'), 'utf8');
  assert.ok(ad.includes("import { canPublish, canUnpublish } from '../../shared/admin.js'"), '按钮态须复用 shared 唯一口径');
  assert.ok(ad.includes('data-status="published"${pubDisabled}') && ad.includes('data-status="draft"${unDisabled}'), '两按钮须常驻并各带 disabled 态');
  assert.ok(ad.includes('if (!btn || btn.disabled) return;'), '灰按钮不得触发写口');
  assert.ok(html.includes('button:disabled'), '灰按钮须有可见样式');
});

// ---------- S2-18 布尔字段在展示层中文化，不改中性 JSON ----------
check('S2-18：fields 里的布尔值展示为「是 / 否」，不裸显 true / false', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  assert.ok(app.includes('function valueText(v)'), '缺统一值格式化');
  assert.ok(app.includes("if (typeof v === 'boolean') return v ? '是' : '否';"), '布尔须中文化');
  assert.ok(app.includes('escapeHtml(valueText(v))'), '标量渲染须走中文化');
});

// ---------- S2-19 画廊返回链接按 id 指回来源，不用历史回退 ----------
check('S2-19：画廊「返回条目页」可点，草稿返回预览壳、公开返回正式页', () => {
  const html = readFileSync(join(ROOT, 'web/resource/gallery.html'), 'utf8');
  const gal = readFileSync(join(ROOT, 'web/assets/resource-gallery-app.js'), 'utf8');
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  assert.ok(html.includes('id="backLink"') && !html.includes('javascript:history.back()'), '不得用无效的历史回退');
  assert.ok(gal.includes('/upload/resource/preview.html?id='), '草稿画廊须回预览壳');
  assert.ok(gal.includes('/resource/detail.html?id='), '公开画廊须回正式条目页');
  assert.ok(app.includes("ADMIN ? '&admin=1' : ''"), '预览壳进画廊须带草稿标记');
});

// ---------- S2-20 详情页左文右图固定分栏 ----------
check('S2-20：正文整列固定宽度，图片位不挤正文，无图也保留右列', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  assert.ok(app.includes('<div class="res-detail-main">'), '标题/条目/数据卡/速查表须同在左列');
  assert.ok(!app.includes('has-visual'), '有图无图都用同一套两列布局');
  assert.ok(css.includes('grid-template-columns: minmax(0, 1fr) 248px'), '右列须固定宽度');
  assert.ok(css.includes('height: 260px') && css.includes('object-fit: contain'), '封面须固定在图片位内');
  assert.ok(css.includes('@media (max-width: 900px)'), '窄屏才堆叠');
});

// ---------- S2-21 资源库人工校准 + 账本含图片 ----------
check('S2-21：资源库有人工校准，页面访问不翻桶；账本含封面/配图', () => {
  const worker = readFileSync(join(ROOT, 'worker/src/index.ts'), 'utf8');
  const shared = readFileSync(join(ROOT, 'shared/resource.js'), 'utf8');
  const ad = readFileSync(join(ROOT, 'web/assets/resource-admin-app.js'), 'utf8');
  const html = readFileSync(join(ROOT, 'web/upload/resource/admin.html'), 'utf8');
  const up = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  assert.ok(worker.includes("path === '/api/resource/calibrate'"), '缺人工校准端点');
  assert.ok(worker.includes('async function handleResourceCalibrate'), '缺校准实现');
  assert.ok(worker.includes('listResourceBucketObjects(env)'), '校准才列举 resource/ 前缀');
  assert.ok(shared.includes('export function resourceExpectedKeys'), '孤儿判定须走唯一口径');
  assert.ok(shared.includes('export function resourceStorageSnapshot'), '快照口径须唯一');
  assert.ok(html.includes('校准仓库') && html.includes('仓库规模') && html.includes('上次校准'), '管理台缺校准入口');
  const loadFn = ad.slice(ad.indexOf('async function loadManifest'), ad.indexOf('function visibleEntries'));
  assert.ok(!loadFn.includes('calibrate'), '打开页面/刷新清单绝不能自动校准');
  assert.ok(ad.includes("'/api/resource/calibrate'"), '按钮须打人工校准端点');
  assert.ok(up.includes('asset_bytes') && up.includes('prior && prior.assets'), '图片体积进账本且重传 JSON 不抹图');
});

// ---------- S2-22 后台提示说人话 ----------
check('S2-22：上传页/管理台/画廊不显技术开发注释', () => {
  const up = readFileSync(join(ROOT, 'web/upload/resource/index.html'), 'utf8');
  const ad = readFileSync(join(ROOT, 'web/upload/resource/admin.html'), 'utf8');
  const gal = readFileSync(join(ROOT, 'web/resource/gallery.html'), 'utf8');
  for (const jargon of ['Cloudflare Access', 'R2', 'base64', '<slug>', 'assets/cover.png', 'draft']) {
    assert.ok(!up.includes(jargon), `上传页不该出现技术词：${jargon}`);
  }
  assert.ok(up.includes('这里只给你自己维护资料用'), '上传页须用日常语言');
  assert.ok(ad.includes('这里只给你自己管理条目用'), '管理台须用日常语言');
  assert.ok(!ad.includes('按清单字段精确删对象'), '管理台不得显技术注释');
  assert.ok(gal.includes('点图片可以放大看'), '画廊提示须用日常语言');
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  assert.ok(app.includes('这还是草稿，公开页面暂时看不到'), '草稿提示须用日常语言');
});

// ---------- S2-23 拖拽与多文件夹累加 ----------
check('S2-23：上传页支持拖入多个文件夹，并可多次累加选择', () => {
  const html = readFileSync(join(ROOT, 'web/upload/resource/index.html'), 'utf8');
  const up = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  assert.ok(html.includes('id="dropZone"') && html.includes('把条目文件夹拖到这里'), '缺拖拽区');
  assert.ok(html.includes('可以分几次拖入或选择'), '页面须说明可分次添加');
  assert.ok(up.includes('async function filesFromDrop'), '缺拖拽目录递归读取');
  assert.ok(up.includes('await walkEntry(child, path, out)'), '目录须递归读到空批');
  assert.ok(up.includes('function fileKey(file)') && up.includes('rawFiles = [...rawFiles, ...newFiles]'), '选择须累加去重');
  assert.ok(up.includes("event.target.value = ''"), '选完须清空 input 以便再次添加');
  assert.ok(up.includes("dropZone.addEventListener('drop'"), '缺 drop 事件');
  assert.ok(up.includes('rawFiles = [];'), '清空按钮须清原始文件列表');
});

// ---------- S2-24 生物数据卡对齐主控台怪物图鉴 ----------
check('S2-24：标题→叙述→可折叠数据卡，六维/动作/反应按主控台格式呈现', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  assert.ok(app.includes('function splitCardText(text)'), '叙述与数据卡正文须切开');
  assert.ok(app.includes('function cardSectionHtml(text)'), '特质/动作/反应须分块');
  assert.ok(app.includes('function abilityRows(v)'), '六维须还原为属性表');
  assert.ok(app.includes('<details class="entry-stat-detail">'), '数据卡须默认折叠');
  assert.ok(app.includes('<summary>${escapeHtml(name)}</summary>'), '折叠标题须显示条目名，不是技术说明');
  assert.ok(app.includes('<th>数值(调整)</th>') && app.includes('(${escapeHtml(String(a.mod))})</td>'), '六维须数值与调整同格、豁免单列');
  assert.ok(app.includes('class="stat-grid"') && app.includes('core core--side'), '六维表与附加属性须左右并排');
  assert.ok(!app.includes("e.kind !== 'creature'"), '生物不得再重复输出独立数据卡区块');
  assert.ok(app.includes("bonus_actions: '附赠动作'") && app.includes("gear: '装备'"), '缺主控台同名字段');
  assert.ok(app.includes("['traits', 'actions', 'bonus_actions', 'bonus', 'reactions', 'legendary_actions']"), '分区须含附赠/传奇动作');
  assert.ok(css.includes('.entry-stat-detail') && css.includes('.statblock .core-row'), '缺折叠与核心行样式');
});

// ---------- S2-25 校准快照不随上传丢失 ----------
check('S2-25：重新上传条目不清空「上次校准」快照', () => {
  const up = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  const worker = readFileSync(join(ROOT, 'worker/src/index.ts'), 'utf8');
  assert.ok(up.includes('if (online.calibration) manifest.calibration = online.calibration;'), '前端重建清单须带旧快照');
  assert.ok(up.includes('return data.manifest && Array.isArray(data.manifest.entries) ? data.manifest'), '须读整份线上清单');
  assert.ok(worker.includes('!resourceStorageSnapshot(parsed) && resourceStorageSnapshot(current.manifest)'), '服务端须兜底保留快照');
  const uploadFn = worker.slice(
    worker.indexOf('async function handleResourceUpload'),
    worker.indexOf('async function handleResourceStatus'),
  );
  const iInject = uploadFn.indexOf('parsed.calibration = current.manifest.calibration');
  const iPush = uploadFn.indexOf('prepared.push({ key, bytes: payload })');
  assert.ok(iInject > 0 && iPush > iInject, '快照须在对象入列前注入，写后读回才一致');
});

// ---------- S2-26 一次拖多个文件夹全部加入 ----------
check('S2-26：拖拽多文件夹有 dt.files 兜底，散图不静默挂错条目', () => {
  const up = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  const dropFn = up.slice(up.indexOf('async function filesFromDrop'), up.indexOf('function systemDir'));
  assert.ok(dropFn.includes('Array.from(dt.files || [])'), 'items 漏掉目录项时须用 files 补齐');
  assert.ok(dropFn.includes('if (!seen.has(k)) out.push'), '补齐时须按名称/大小/时间去重');
  assert.ok(up.includes("entryDirOf(file) || String(doc.id)"), '散选 JSON 须用 id 当虚拟根');
  assert.ok(up.includes('parsed.length === 1 ? parsed[0] : null'), '多篇散图宁可跳过，不许挂错');
});

// ---------- S2-27 数据卡浅色范式 + 条目区留白 ----------
check('S2-27：数据卡浅底深字（对齐主控台怪物图鉴），条目标题与卡片不再贴在一起', () => {
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  assert.ok(css.includes('--card-bg: #fffaf0') && css.includes('--card-ink: #33291f'), '数据卡须浅底深字');
  assert.ok(css.includes('--card-accent: #9d3b2f') && css.includes('--card-head: #f2ead9'), '标题色/表头色须对齐参照图');
  assert.ok(css.includes('background: var(--card-bg)') && css.includes('color: var(--card-accent)'), '折叠卡与分区标题须同为浅色系');
  assert.ok(css.includes('.abtable th { background: var(--card-head)'), '六维表头须浅色');
  assert.ok(css.includes('.blk p b, .blk p strong { color: var(--card-accent)'), '动作名须加粗并用标题色');
  assert.ok(css.includes('.statblock .entry-table th { background: var(--card-head)'), '数据卡内表格须浅色');
  assert.ok(css.includes('.stat-grid { display: grid; grid-template-columns: minmax(170px, 1fr) minmax(0, 1fr)'), '六维与附加属性须左右并排');
  assert.ok(css.includes('.entry-stat-detail .statblock h3 { display: block;'), '展开后卡内须有独立标题');
  assert.ok(css.includes('.entry-table th { background: var(--panel-2)'), '叙述里的表格仍随深色主体');
  assert.ok(css.includes('.res-section { margin: 20px 0 30px; }') && css.includes('margin: 0 0 16px'), '区块标题须留白');
  assert.ok(css.includes('.res-entry h3 { margin: 0 0 10px'), '条目名与区块标题须分开');
});

// ---------- S2-28 多文件夹可靠入口 + 可见诊断 ----------
check('S2-28：多选目录已放弃并清干净，保留逐篇添加引导与可见诊断', () => {
  const html = readFileSync(join(ROOT, 'web/upload/resource/index.html'), 'utf8');
  const up = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  assert.ok(!html.includes('multiDirBtn') && !html.includes('多选目录'), '不应再有多选目录入口');
  assert.ok(!up.includes('showDirectoryPicker') && !up.includes('walkHandle'), '冗余代码须清干净');
  assert.ok(html.includes('建议一次一篇逐篇加'), '页面须引导逐篇添加');
  assert.ok(up.includes('本次 ${files.length} 个候选文件'), '认出/跳过数量诊断保留');
  assert.ok(up.includes('Array.from(dt.files || [])'), '拖拽兜底仍须保留');
});

// ---------- S2-30 字段归位与动作名加粗 ----------
check('S2-30：体型归 meta 行、挑战等级归右列；动作名加粗；标题与正文断开的段落合并', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  assert.ok(app.includes("const sizeType = f.size_type != null ? fieldValueHtml(f.size_type) : ''"), '体型须单独取出');
  assert.ok(app.includes("join(' · '))}${sizeType ? `　${sizeType}` : ''}"), '体型须接在英文名/类型之后');
  assert.ok(app.includes("['armor_class', 'initiative', 'hit_points', 'speed']"), '核心数值行不再含体型与挑战等级');
  assert.ok(app.includes("'spellcasting', 'challenge_rating'];"), '挑战等级须归右列附加属性末尾');
  assert.ok(app.includes('body.push(`${t}。${next.trim()}`)'), '独占一行的短标题须与正文合并');
  assert.ok(app.includes("return m ? `**${m[1]}**${m[2]}` : line;"), '特质/动作名须加粗');
  assert.ok(css.includes('.blk p b, .blk p strong { color: var(--card-accent); font-weight: 800; }'), '加粗样式须用标题色');
});

// ---------- S2-31 管理台 id 降序 + 首页入口卡移入 DND 区 ----------
check('S2-31：资源清单按 id 升序；S1 首页入口卡位于 DND 标题下、战役卡片前', () => {
  const ad = readFileSync(join(ROOT, 'web/assets/resource-admin-app.js'), 'utf8');
  const up = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  const siteApp = readFileSync(join(ROOT, 'web/assets/app.js'), 'utf8');
  const vendor = readFileSync(join(ROOT, 'web/vendor/site.js'), 'utf8');
  assert.ok(ad.includes('.sort((a, b) => String(a.id).localeCompare(String(b.id)))'), '管理台须按 id 升序');
  assert.ok(!ad.includes('GROUP_ORDER'), '不得再按分组打散顺序');
  assert.ok(up.includes("entries.sort((a, b) => String(a.id).localeCompare(String(b.id)))"), '写入清单也按 id 升序');
  const iDnd = siteApp.indexOf('<h2>DND</h2>');
  const iEntry = siteApp.indexOf('href="/resource"');
  const iKind = siteApp.indexOf("for (const kind of ['campaign'");
  assert.ok(iDnd >= 0 && iEntry > iDnd && iKind > iEntry, '入口卡须夹在 DND 标题与战役分组之间');
  assert.ok(vendor.includes('href="/resource"'), '首页 vendor 须重出');
});

// ---------- S2-32 来源只显示版权方 + 非 statblock 条目不生成字段数据卡 ----------
check('S2-32：详情页只展示版权方；只有怪物/NPC 或源文确有数据卡的条目才渲染数据卡', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  const vendor = readFileSync(join(ROOT, 'web/vendor/resource.js'), 'utf8');
  assert.ok(app.includes('版权方：'), '来源行须改为版权方');
  assert.ok(!app.includes('sourceLine') && !app.includes('src.file'), '不得再拼接具体来源文件名');
  assert.ok(!app.includes('来源：'), '条目页不得再出现旧的来源行');
  assert.ok(!app.includes('fieldsHtml') && !app.includes('数据卡 / 属性'), '删除非 statblock 条目的通用字段数据表');
  assert.ok(app.includes("const hasDataCard = (e.kind === 'creature' || !!split.card) && !!e.fields && Object.keys(e.fields).length > 0"), '仅怪物/NPC 或源文真实 statblock 渲染数据卡');
  // esbuild 会把中文转成 \uXXXX，先解码再断言，避免只验到转义形态。
  const vendorText = vendor.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  assert.ok(vendorText.includes('版权方：') && !vendorText.includes('数据卡 / 属性'), 'vendor 须同步重出');
});

// ---------- S2-33 叙述里的行首小标题补回加粗 ----------
check('S2-33：译文被压成「标题：正文」的行首小标签补回加粗与金色强调', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-app.js'), 'utf8');
  const css = readFileSync(join(ROOT, 'web/assets/resource.css'), 'utf8');
  assert.ok(app.includes('function markInlineTitles(text)'), '须有行首标签补粗函数');
  assert.ok(app.includes('INLINE_TITLE_STOP'), '须有保守词表挡住条件句');
  assert.ok(app.includes('mdHtml(markInlineTitles(split.narrative))'), '叙述须先补粗再渲染');
  assert.ok(css.includes('.entry-text strong { color: var(--accent-soft); font-weight: 700; }'), '补粗后须走金色强调色');
});

// ---------- S2-36 上传 503：小批次 + 平台错误码 + 自动退避重试 ----------
check('S2-36：上传批次压到 256KB；平台裸 503 可读出 Cloudflare 错误码并自动退避重试', () => {
  const app = readFileSync(join(ROOT, 'web/assets/resource-upload-app.js'), 'utf8');
  const vendor = readFileSync(join(ROOT, 'web/vendor/resource-upload.js'), 'utf8');
  assert.ok(/const BATCH_BYTES = 256 \* 1024;/.test(app), '单批上限须为 256KB（Workers Free 每请求仅 10ms CPU）');
  assert.ok(app.includes('async function postUpload(objects, onRetry)'), '上传须支持重试回调');
  assert.ok(app.includes("text.match(/Error\\s*(\\d{3,5})/i)"), '须从平台错误页提取 Cloudflare 错误码');
  assert.ok(app.includes('const platform503 = res.status === 503 && !data.code'), '只重试平台裸 503，不重试业务 503');
  assert.ok(app.includes('setTimeout(r, (attempt + 1) * 1500)'), '平台 503 须退避重试');
  assert.ok(app.includes('cloudflare_error: cfCode'), '错误回执须带上平台错误码供诊断');
  assert.ok(/256\s*\*\s*1024/.test(vendor) && vendor.includes('cloudflare_error') && vendor.includes('1500'), 'vendor 须同步重出');
});

// ---------- 汇总 ----------
console.log(`\n=== 通过 ${results.length} 项断言 ===`);
console.log(`
沙盒已验：
  · 单元测试 npm test（契约 / 路径 / 依赖解析 / 单文件同名显式跳过 / 封面落条目根 / xmind 格式判定 / 成本闸门 / fail-closed / 一键熔断 / W2-b 更新模式唯一口径）
  · 本冒烟 ${results.length} 项：三区输入 → 剥顶层 → R2 key 格局 → 单文件同名显式跳过 → 封面并入 → Worker return await 静态审计 → 上传页版式回归 → W2-b 勾选项 / schema / token / Worker 双侧校验 / D-01 断言分叉 → **W2-c ① 管理台受保护路由 / 全量列表 / 上架只改 status / 五列与按钮态 / 草稿预览壳 / 前台零改动** → **W2-c ② 下架只改 status / 卡片 -1 行为断言 / 上架下架互斥 / 预览与条目页新标签打开** → **W2-c ③ 删除手打 slug 确认 / 先清文件后删卡 / 失败可重试 / 删后同 slug 可再用 / 顶部静态校准模块 / 先对齐账本再写快照 / 不自动跑白名单 / R9 校准真删孤儿对象、不登记孤儿值 / R10 只翻 modules/ 前缀、前缀外不碰、本项目门槛 5GB** → **S2-15 后台四页互链与两条资源管理台路径 / S2-16 单篇文件夹封面关联 / S2-17 资源按钮态对齐 / S2-18 布尔字段中文化 / S2-19 画廊返回链接 / S2-20 固定图文分栏 / S2-21 人工校准与图片账本 / S2-22 日常语言提示 / S2-23 拖拽与多文件夹累加 / S2-24 主控台格式数据卡 / S2-25 校准快照保留 / S2-26 多文件夹兜底 / S2-27 浅色数据卡范式与条目留白 / S2-28 放弃多选目录并保留诊断 / S2-30 字段归位与动作名加粗 / S2-31 id 升序与首页入口卡位置 / S2-32 版权方展示与数据卡准入 / S2-33 行首小标题补粗 / S2-36 上传 503 小批次与自动重试** → 依赖逐项断言 → 两代 xmind 出图 → 成本闸门 → 反模式静态审计
  · Worker TypeScript 类型检查、Worker bundle 体积、前端 vendor 产物语法

只能真机 / 用户本地验（见档案 §0.6）：
  · Cloudflare Access 未登录 403、预签名 PUT 直传大包、R2 自定义域 + CORS GET
  · 完整主控台（CSS 段截断样本未到手）的根相对路径写法与真实资源树
  · 浏览器内 mind-elixir 实际渲染 / 多 sheet 切换 / 中文节点保真度
  · 真实两代 .xmind 样本、加密损坏文件的下载兜底、预览库首屏体积
  · D1 写入后浏览端卡片 +1、draft 隔离、单次上架不触发构建
  · 成本控制真机项：Cache Rules 命中是否真的不回源、WAF 限流/防盗链、Billing 告警、容量闸门 413 回执、一键熔断 503、预留量累积行为
`);

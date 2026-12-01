// S2 辅助资源子系统 · 条目页唯一渲染逻辑（独立源码，产物 web/vendor/resource.js）。
// 纯静态直出：不经过 Worker；读 R2 公开域的清单与条目 JSON。
// 清单里含 draft：浏览端不渲染（不挂书架），/upload/ 下的受保护预览壳可读全量。
// draft 数据本身上传后即在 R2 公开域可访问（用户口径）；前端过滤只是浏览端呈现规则，不是保密边界。
// 与模组库 site.js 同一机制：ADMIN = 路径在 /upload/ 下；区别是这里两个壳共用同一份 R2 清单，
// 只靠 ADMIN 决定是否跳过前端过滤（模组库是公开/后台两个不同端点）。
import { escapeHtml } from '../../shared/web-utils.js';

const ADMIN = location.pathname.startsWith('/upload/');

// R2 公开域基址（与 wrangler.toml 的 R2_PUBLIC_BASE_URL 同源）。纯静态无 Worker 现场推导，
// 换域时改这一处。清单条目里的 json / cover 都是 resource/ 开头的相对 key。
const R2_BASE = 'https://warehouseasset.finewinginnovation.cn';

// 五类互斥主分组（v12 §0.4），顺序即首页呈现顺序。
const GROUPS = ['装备与道具', '消耗品', '状态与效应', 'NPC与伙伴', '机制与随机表'];
const GROUP_HINT = {
  '装备与道具': '武器、护甲、奇物与工具',
  '消耗品': '药剂、食物、毒物与使用后消耗的物品',
  '状态与效应': '祝福、诅咒、疾病等状态性内容',
  'NPC与伙伴': '怪物、匪帮、魔宠与可召唤伙伴',
  '机制与随机表': '流程系统、遭遇表、战利品表与占卜',
};

function resourceUrl(key) {
  if (!key) return '';
  if (/^https?:\/\//i.test(key)) return key;
  return `${R2_BASE}/${encodeURI(key)}`;
}

// 清单里每条：id/title_zh/title_en/aliases/category/group/series/volume/tags/cover/json/entries/tables/...
function searchBlob(entry) {
  return [entry.title_zh, entry.title_en, ...(entry.aliases || []), ...(entry.tags || [])]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

// 五类互斥主分组对应的色条 class（纯文字 block 的视觉锚点，不依赖任何图片）。
const GROUP_CLASS = {
  '装备与道具': 'g-item',
  '消耗品': 'g-consumable',
  '状态与效应': 'g-effect',
  'NPC与伙伴': 'g-npc',
  '机制与随机表': 'g-mechanic',
};

function cardHtml(entry) {
  const volume = entry.volume && Number(entry.volume) > 1 ? ` · 第 ${entry.volume} 卷` : '';
  const stats = [
    entry.entries ? `<span>${entry.entries} 条</span>` : '',
    entry.tables ? `<span>${entry.tables} 表</span>` : '',
  ].filter(Boolean).join('');
  const badge = GROUP_CLASS[entry.group] || '';
  return `<a class="res-card ${badge}" href="/resource/detail.html?id=${encodeURIComponent(entry.id)}">
    <span class="res-card__bar" aria-hidden="true"></span>
    <div class="res-card__body">
      <h3 class="res-card__title">${escapeHtml(entry.title_zh || entry.title_en)}<span class="res-card__vol">${escapeHtml(volume)}</span></h3>
      <p class="res-card__group">${escapeHtml(entry.group || '')}</p>
      <p class="res-card__desc">${escapeHtml(entry.summary || '')}</p>
      <p class="res-card__stats">${stats}</p>
    </div>
  </a>`;
}

function renderHome(entries, group) {
  const app = document.getElementById('app');
  // 下拉分组筛选：全部 或 五类之一（GROUPS 之外的空值＝全部）。
  const g = GROUPS.includes(group) ? group : '';
  const visible = entries.filter((e) => {
    if (e.status !== 'published') return false;
    if (!g) return true;
    return e.group === g;
  });

  const groups = [];
  for (const group of GROUPS) {
    const items = visible.filter((e) => e.group === group);
    if (!items.length) continue;
    items.sort((a, b) => {
      const s = String(a.series || a.id).localeCompare(String(b.series || b.id));
      return s !== 0 ? s : Number(a.volume || 1) - Number(b.volume || 1);
    });
    groups.push(
      `<section class="res-section"><h2>${escapeHtml(group)}<small>${escapeHtml(GROUP_HINT[group] || '')}</small></h2>` +
      `<div class="res-grid">${items.map(cardHtml).join('')}</div></section>`,
    );
  }
  app.innerHTML = groups.length
    ? groups.join('')
    : `<p class="empty">${g ? `「${escapeHtml(g)}」分组下还没有已发布的条目。` : '目前还没有已发布的资源条目。'}</p>`;
}

// 轻量 Markdown 渲染：译文 text / flavor 里带 ### 小标题、**粗体**、- 列表、|表格|。
// 先把整段 escapeHtml 防注入，再把转义后的标记换成 HTML；只支持这几种，不引外部库。
function mdHtml(text) {
  const escaped = escapeHtml(String(text ?? ''));
  const lines = escaped.split('\n');
  const out = [];
  let inList = false;
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
  const inline = (s) => s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  const cells = (s) => s.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
  const isTableRow = (s) => /^\s*\|.*\|\s*$/.test(s);
  const isSep = (s) => isTableRow(s) && cells(s).every((c) => /^:?-{2,}:?$/.test(c));
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trimEnd();
    // 表格：当前行是 |...| 且下一行是 |---|---| 分隔行 → 收集连续行成 <table>
    if (isTableRow(line) && i + 1 < lines.length && isSep(lines[i + 1].trimEnd())) {
      closeList();
      const head = cells(line);
      const body = [];
      i += 2; // 跳过表头与分隔行
      while (i < lines.length && isTableRow(lines[i].trimEnd())) {
        body.push(cells(lines[i].trimEnd()));
        i += 1;
      }
      i -= 1; // 回退一行，让 for 的下一次迭代从这里继续
      const thead = head.map((c) => `<th>${inline(c)}</th>`).join('');
      const tbody = body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('');
      out.push(`<div class="entry-table-wrap"><table class="entry-table"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`);
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      closeList();
      const level = Math.min(h[1].length + 2, 6); // ### → h5，避免压过条目 h3
      out.push(`<h${level} class="entry-subhead">${inline(h[2])}</h${level}>`);
      continue;
    }
    const li = line.match(/^\s*[-*]\s+(.*)$/);
    if (li) {
      if (!inList) { out.push('<ul class="entry-list">'); inList = true; }
      out.push(`<li>${inline(li[1])}</li>`);
      continue;
    }
    closeList();
    if (!line.trim()) continue;
    out.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  return out.join('');
}

// ===== 结构化数据块渲染（fields → 主控台标准格式数据卡，纯静态只读）=====
// 字段中文标签：未命中时用原键名（snake_case 转空格）兜底，不编造译名。
const FIELD_LABEL = {
  price: '价格', weight: '重量', rarity: '稀有度', requires_attunement: '需要调谐',
  duration: '持续时间', damage: '伤害', damage_type: '伤害类型', effect_range: '效应范围',
  save_dc: '豁免 DC', save_dcs: '豁免 DC', special_effects: '特殊效果', usage_limit: '使用限制',
  area: '区域', size_type: '体型与类型', armor_class: '护甲等级', hit_points: '生命值',
  speed: '速度', initiative: '先攻', skills: '技能', senses: '感官', languages: '语言',
  challenge_rating: '挑战等级', xp: '经验值', proficiency_bonus: '熟练加值',
  damage_immunities: '伤害免疫', damage_resistances: '伤害抗性', condition_immunities: '状态免疫',
  traits: '特质', actions: '动作', reactions: '反应', legendary_actions: '传奇动作',
  spellcasting: '施法', abilities: '属性',
  birth_month: '出生月', symbol: '象征', dates: '日期', element: '元素', modality: '形态',
  ruling_planet: '主星', keywords: '关键词',
};
const ABILITY_LABEL = { str: '力量', dex: '敏捷', con: '体质', int: '智力', wis: '感知', cha: '魅力' };

function fieldLabel(key) {
  return FIELD_LABEL[key] || String(key).replace(/_/g, ' ');
}

// 结构化数据里的布尔值是中性载体（如 requires_attunement: true），展示层才转成中文。
// 不改 YAML / JSON：它们要保留给检索与下游程序使用。
function valueText(v) {
  if (typeof v === 'boolean') return v ? '是' : '否';
  return String(v ?? '');
}

// 标量 / list / dict 通用值渲染：list → <ul>，dict → 内嵌键值行。
function fieldValueHtml(v) {
  if (Array.isArray(v)) {
    if (!v.length) return '';
    if (v.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      // [{name,text}] → 带小标题的段落（特质 / 动作 / 反应）
      return v.map((x) => `<p><b>${escapeHtml(String(x.name || ''))}：</b>${escapeHtml(valueText(x.text))}</p>`).join('');
    }
    return `<ul class="entry-list">${v.map((x) => `<li>${escapeHtml(valueText(x))}</li>`).join('')}</ul>`;
  }
  if (v && typeof v === 'object') {
    return `<div class="field-sub">${Object.entries(v).map(([k, x]) =>
      `<span class="field-sub__kv"><b>${escapeHtml(fieldLabel(k))}</b> ${escapeHtml(valueText(x))}</span>`).join('')}</div>`;
  }
  return escapeHtml(valueText(v));
}

// 生物数据卡：核心数值 + 六维属性表 + 特质/动作/反应分区（主控台 statblock 标准格式）。
function statBlockHtml(entry) {
  const f = entry.fields || {};
  const corePairs = ['size_type', 'armor_class', 'initiative', 'hit_points', 'speed', 'challenge_rating']
    .filter((k) => f[k] != null)
    .map((k) => `<b>${escapeHtml(fieldLabel(k))}</b> ${fieldValueHtml(f[k])}`)
    .join('　');
  const ab = f.abilities && typeof f.abilities === 'object' && !Array.isArray(f.abilities) ? f.abilities : null;
  let abTable = '';
  if (ab) {
    const rows = ['str', 'dex', 'con', 'int', 'wis', 'cha'].map((k) => {
      const a = ab[k] || {};
      return `<tr><td>${escapeHtml(ABILITY_LABEL[k])}</td><td>${escapeHtml(String(a.score ?? ''))}</td><td>${escapeHtml(String(a.mod ?? ''))}</td><td>${escapeHtml(String(a.save ?? ''))}</td></tr>`;
    }).join('');
    abTable = `<table class="abtable"><thead><tr><th>属性</th><th>数值</th><th>调整</th><th>豁免</th></tr></thead><tbody>${rows}</tbody></table>`;
  }
  const detailPairs = ['skills', 'senses', 'languages', 'xp', 'proficiency_bonus', 'damage_immunities', 'damage_resistances', 'condition_immunities', 'spellcasting']
    .filter((k) => f[k] != null)
    .map((k) => `<p><b>${escapeHtml(fieldLabel(k))}：</b>${fieldValueHtml(f[k])}</p>`).join('');
  const sections = ['traits', 'actions', 'reactions', 'legendary_actions']
    .filter((k) => Array.isArray(f[k]) && f[k].length)
    .map((k) => `<div class="blk"><h4>${escapeHtml(fieldLabel(k))}</h4>${fieldValueHtml(f[k])}</div>`).join('');
  return `<div class="statblock">
    <h3>${escapeHtml(entry.name_zh || entry.name_en || '')}</h3>
    <div class="meta">${escapeHtml([entry.name_en, entry.type].filter(Boolean).join(' · '))}</div>
    <div class="core">${corePairs}</div>
    ${abTable}
    ${detailPairs ? `<div class="core">${detailPairs}</div>` : ''}
    ${sections}
  </div>`;
}

// 通用字段表：其余条目的 fields 渲染成「字段 | 值」表（主控台 .core 紧凑风格）。
function fieldsHtml(entry) {
  const f = entry.fields || {};
  const keys = Object.keys(f);
  if (!keys.length) return '';
  if (entry.kind === 'creature' || f.abilities) return statBlockHtml(entry);
  const rows = keys.map((k) => `<tr><th>${escapeHtml(fieldLabel(k))}</th><td>${fieldValueHtml(f[k])}</td></tr>`).join('');
  return `<div class="statblock statblock--fields"><h3>属性数据</h3><table class="field-table"><tbody>${rows}</tbody></table></div>`;
}

function rowHtml(row) {
  const roll = row.roll ?? row.roll_min ?? '';
  const label = row.label != null ? row.label : (row.text != null ? row.text : '');
  return `<tr><td class="dice-roll">${escapeHtml(String(roll))}</td><td>${escapeHtml(String(label))}</td></tr>`;
}

function tableHtml(table) {
  const id = `res-tbl-${table.id}`;
  const cols = Array.isArray(table.columns) ? table.columns : ['点数', '结果'];
  const head = cols.map((c) => `<th>${escapeHtml(String(c))}</th>`).join('');
  const rows = (table.rows || []).map(rowHtml).join('');
  const trigger = table.trigger ? `<p class="table-trigger">触发：${escapeHtml(String(table.trigger))}</p>` : '';
  const isRollable = table.kind === 'random_table' || !!table.dice;
  const rollBtn = isRollable
    ? `<button class="roll-btn" type="button" data-table="${escapeHtml(id)}">掷一下${table.dice ? `（${escapeHtml(String(table.dice))}）` : ''}</button>`
    : `<span class="table-lookup">速查表（无骰式）</span>`;
  const outId = `${id}-out`;
  return `<section class="res-table" id="${escapeHtml(id)}">
    <h3>${escapeHtml(table.title || table.id)}${table.dice ? `<span class="dice-tag">${escapeHtml(String(table.dice))}</span>` : ''}</h3>
    ${trigger}
    <div class="table-actions">${rollBtn}<output class="roll-out" id="${escapeHtml(outId)}"></output></div>
    <div class="table-scroll"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>
  </section>`;
}

// 极简骰子解析：dN / NdM+K / 常量。只用于前端掷表，不做复杂表达式。
function rollDice(expr) {
  const s = String(expr || '').toLowerCase().replace(/\s+/g, '');
  const m = s.match(/^(\d*)d(\d+)(?:([+-])(\d+))?$/);
  if (!m) return null;
  const n = Math.min(Number(m[1] || 1), 100);
  const sides = Number(m[2]);
  if (!Number.isFinite(sides) || sides < 2) return null;
  let total = 0;
  for (let i = 0; i < n; i += 1) total += Math.floor(Math.random() * sides) + 1;
  if (m[3] === '+') total += Number(m[4]);
  if (m[3] === '-') total -= Number(m[4]);
  return total;
}

function bindRolls(doc, tables) {
  const byDomId = new Map(tables.map((t) => [`res-tbl-${t.id}`, t]));
  doc.querySelectorAll('.roll-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const table = byDomId.get(btn.dataset.table);
      if (!table) return;
      const out = doc.getElementById(`res-tbl-${table.id}-out`);
      let target = rollDice(table.dice);
      if (target == null && Array.isArray(table.roll_range)) {
        const [lo, hi] = table.roll_range;
        target = Math.floor(Math.random() * (Number(hi) - Number(lo) + 1)) + Number(lo);
      }
      if (target == null) {
        if (out) out.textContent = '无法解析骰式，请手动查表。';
        return;
      }
      const row = (table.rows || []).find(
        (r) => Number(r.roll) === target || (Array.isArray(r.roll_range) && target >= Number(r.roll_range[0]) && target <= Number(r.roll_range[1])),
      );
      const text = row ? (row.label || row.text || '') : '（本表无对应行）';
      if (out) out.textContent = `掷出 ${target}：${text}`;
    });
  });
}

// 读清单：404＝首次部署尚未上传数据（预期状态），返回空清单而非抛错；其它状态仍报错。
async function fetchManifest() {
  const res = await fetch(`${R2_BASE}/resource/index.json`, { cache: 'no-store' });
  if (res.status === 404) return { entries: [], missing: true };
  if (!res.ok) throw new Error(`清单读取失败（${res.status}）`);
  const idx = await res.json();
  return { entries: Array.isArray(idx.entries) ? idx.entries : [], missing: false };
}

async function loadEntry(id) {
  const idxRes = await fetchManifest();
  const idx = idxRes;
  const entries = Array.isArray(idx.entries) ? idx.entries : [];
  const meta = entries.find((e) => e.id === id);
  // 浏览端只放 published；/upload/ 受保护壳跳过过滤，draft 也能渲染（对齐模组库 ADMIN 机制）。
  if (!meta || (!ADMIN && meta.status !== 'published')) return null;
  const dataRes = await fetch(resourceUrl(meta.json), { cache: 'no-store' });
  if (!dataRes.ok) throw new Error(`条目读取失败（${dataRes.status}）`);
  const data = await dataRes.json();
  return { meta, data };
}

function renderDetail(payload) {
  const app = document.getElementById('app');
  if (!payload) {
    app.innerHTML = `<div class="error-box">${ADMIN ? '找不到该条目（含草稿）。' : '找不到该条目，或它尚未发布（draft 不出现在浏览端）。'}</div>`;
    return;
  }
  const { meta, data } = payload;
  document.title = `${meta.title_zh || meta.title_en} · TRPG 工具库`;
  const badge = GROUP_CLASS[meta.group] || '';
  const entriesHtml = (data.entries || []).map((e) => {
    const name = e.name_zh || e.name_en || e.id;
    // 生物条目：text 本身就是完整数据卡译文，与 fields 结构化数据卡重复。
    // 折叠 text（默认收起，保留核对入口），默认展示结构化数据卡；风味叙述仍正常显示。
    const hasDataCard = e.kind === 'creature' && e.fields && Object.keys(e.fields).length;
    const text = e.text
      ? hasDataCard
        ? `<details class="entry-source-detail"><summary>原文数据卡译文（点开核对）</summary><div class="entry-text">${mdHtml(e.text)}</div></details>`
        : `<div class="entry-text">${mdHtml(e.text)}</div>`
      : '';
    const flavor = e.flavor ? `<blockquote class="entry-flavor">${mdHtml(e.flavor)}</blockquote>` : '';
    return `<article class="res-entry"><h3>${escapeHtml(name)}</h3>${text}${flavor}</article>`;
  }).join('');
  // 结构化数据块：每条有 fields 的 entry 各出一张数据卡（主控台 statblock 标准格式）。
  const dataFields = (data.entries || []).map(fieldsHtml).filter(Boolean).join('');
  const tables = Array.isArray(data.tables) ? data.tables : [];
  // tables[].id 是深链唯一键（trigger 会重复，不能当键）。
  const tablesHtml = tables.map(tableHtml).join('');
  const src = data.source || {};
  const sourceLine = [src.publisher, src.file].filter(Boolean).join(' · ');
  const draftNotice = ADMIN && meta.status !== 'published'
    ? `<div class="res-draft-notice">这还是草稿，公开页面暂时看不到。确认内容没问题后，去资源管理台上架。</div>`
    : '';
  // 美术入口：清单条目的 assets 由上传动作写入（传了才有），前端只读不推导。
  const assets = meta.assets || {};
  const coverUrl = assets.cover ? resourceUrl(assets.cover) : '';
  const artCount = Array.isArray(assets.art) ? assets.art.length : 0;
  const galleryUrl = `/resource/gallery.html?id=${encodeURIComponent(meta.id)}${ADMIN ? '&admin=1' : ''}`;
  const artEntry = artCount
    ? `<a class="res-art-entry" href="${escapeHtml(galleryUrl)}" target="_blank" rel="noopener">美术资源（${artCount} 张）↗</a>`
    : '';
  // 封面 + 美术入口同列；宽屏在正文右侧、窄屏在正文上方（CSS 控制）。
  const visual = coverUrl || artEntry
    ? `<aside class="res-detail-visual">
        ${coverUrl ? `<img class="res-detail-cover" src="${escapeHtml(coverUrl)}" alt="封面" loading="lazy">` : ''}
        ${artEntry}
      </aside>`
    : '';
  // 左列固定承载全部文字内容；右列预留给封面/美术入口，没图也保留空位，图片尺寸不再挤压正文。
  app.innerHTML = `
    ${draftNotice}
    <div class="res-detail-layout">
      <div class="res-detail-main">
        <div class="res-detail-head ${badge}">
          <span class="res-detail-head__bar" aria-hidden="true"></span>
          <div>
            <h2>${escapeHtml(meta.title_zh || meta.title_en)}</h2>
            <p class="meta">${escapeHtml(meta.group || '')}${meta.volume > 1 ? ` · 第 ${meta.volume} 卷` : ''}${meta.category ? ` · ${escapeHtml(meta.category)}` : ''}</p>
            <p class="summary">${escapeHtml(meta.summary || '')}</p>
            ${sourceLine ? `<p class="meta">来源：${escapeHtml(sourceLine)}</p>` : ''}
          </div>
        </div>
        ${entriesHtml ? `<section class="res-section"><h2>条目</h2>${entriesHtml}</section>` : ''}
        ${dataFields ? `<section class="res-section"><h2>数据卡 / 属性</h2>${dataFields}</section>` : ''}
        ${tablesHtml ? `<section class="res-section"><h2>随机表 / 速查表</h2>${tablesHtml}</section>` : ''}
        <div class="notice">本站为公开只读索引。中文译文为<strong>非官方粉丝翻译，禁止商用</strong>；原译者声明与第三方物料声明随原文完整保留。${meta.copyright ? `<br>${escapeHtml(meta.copyright)}` : ''}</div>
      </div>
      ${visual}
    </div>`;
  bindRolls(document, tables);
}

async function main() {
  const app = document.getElementById('app');
  const page = document.body.dataset.page;
  try {
    if (page === 'resource-detail') {
      const id = new URLSearchParams(location.search).get('id') || '';
      const hash = location.hash ? location.hash.slice(1) : '';
      const payload = await loadEntry(id);
      renderDetail(payload);
      if (hash) {
        const target = document.getElementById(hash);
        if (target) target.scrollIntoView({ behavior: 'smooth' });
      }
    } else {
      const { entries, missing } = await fetchManifest();
      const picker = document.getElementById('resource-group');
      const params = new URLSearchParams(location.search);
      const initial = params.get('group') || '';
      if (picker) {
        picker.value = GROUPS.includes(initial) ? initial : '';
        picker.addEventListener('change', () => {
          const g = picker.value;
          const url = new URL(location.href);
          if (g) url.searchParams.set('group', g); else url.searchParams.delete('group');
          history.replaceState(null, '', url);
          renderHome(entries, g);
        });
      }
      if (missing) {
        // 首次部署空桶：清单还没上传（预期），显示引导而非报错。
        app.innerHTML = '<div class="empty-state"><h2>资源库即将开放</h2>'
          + '<p>数据尚未上传。请先完成 R2 上传与管理台上架，公开页会自动显示已发布条目。</p>'
          + '<p class="hint">已部署代码但未上传数据时出现此页属正常现象。</p></div>';
      } else {
        renderHome(entries, initial);
      }
    }
  } catch (err) {
    app.innerHTML = `<div class="error-box">载入失败：${escapeHtml(err.message)}。请稍后刷新重试。</div>`;
  }
}

main();

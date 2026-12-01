// S2 辅助资源库管理台逻辑（独立产物 web/vendor/resource-admin.js）。
// 读 /api/resource/index（Access）；逐条上架/下架、删除；不批量翻转。
import { canPublish, canUnpublish } from '../../shared/admin.js';
import { resourceStorageSnapshot } from '../../shared/resource.js';
import { escapeHtml } from '../../shared/web-utils.js';

const $ = (id) => document.getElementById(id);
let manifest = null;
let storage = null;

const GROUP_ORDER = ['装备与道具', '消耗品', '状态与效应', 'NPC与伙伴', '机制与随机表'];

async function getJSON(url, options) {
  const res = await fetch(url, { cache: 'no-store', ...(options || {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function loadManifest() {
  const data = await getJSON('/api/resource/index');
  manifest = data.manifest;
  storage = data.storage || resourceStorageSnapshot(data.manifest);
  render();
}

function visibleEntries() {
  const showDraft = $('showDraft').checked;
  const showPub = $('showPublished').checked;
  return (manifest?.entries || []).filter(
    (e) => (e.status === 'published' && showPub) || (e.status === 'draft' && showDraft),
  );
}

function render() {
  if (!manifest) return;
  const entries = manifest.entries || [];
  const pub = entries.filter((e) => e.status === 'published').length;
  const bytes = entries.reduce((n, e) => n + (Number(e.bytes) || 0), 0);
  $('adminSummary').textContent =
    `共 ${entries.length} 条：published ${pub} / draft ${entries.length - pub}；` +
    `账本 ${(bytes / 1024 / 1024).toFixed(2)} MB / 2048 MB（${(bytes / (2 * 1024 * 1024 * 1024) * 100).toFixed(3)}%）。`;

  // 顶部显示上次人工校准留下的快照；打开页面 / 刷新清单都不重新清点文件。
  $('storageSize').textContent = storage ? `${(storage.totalBytes / 1024 / 1024).toFixed(2)} MB` : '尚未校准';
  $('storageAt').textContent = storage ? String(storage.calibratedAt).replace('T', ' ').slice(0, 19) : '尚未校准';

  const rows = visibleEntries()
    .slice()
    .sort((a, b) => {
      const g = GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group);
      return g !== 0 ? g : String(a.id).localeCompare(String(b.id));
    })
    .map((e) => {
      const isPub = e.status === 'published';
      const statusClass = isPub ? 'badge ok' : 'badge';
      // 与模组管理台对齐：两个按钮常驻，按状态只亮一个（disabled 不触发点击）。
      const pubDisabled = canPublish(e.status) ? '' : ' disabled';
      const unDisabled = canUnpublish(e.status) ? '' : ' disabled';
      return `<tr data-id="${escapeHtml(e.id)}">
        <td><code>${escapeHtml(e.id)}</code></td>
        <td>${escapeHtml(e.title_zh || e.title_en || '')}</td>
        <td>${escapeHtml(e.group || '')}</td>
        <td>${e.entries || 0} 条 / ${e.tables || 0} 表</td>
        <td><span class="${statusClass}">${escapeHtml(e.status)}</span></td>
        <td class="ops">
          <a class="open-link" href="${e.status === 'published' ? '/resource/detail.html' : '/upload/resource/preview.html'}?id=${encodeURIComponent(e.id)}" target="_blank" rel="noopener">${e.status === 'published' ? '条目页' : '预览页'}</a>
          <button type="button" data-act="status" data-status="published"${pubDisabled}>上架</button>
          <button type="button" data-act="status" data-status="draft"${unDisabled}>下架</button>
          <button type="button" data-act="delete" class="danger">删除</button>
        </td>
      </tr>`;
    })
    .join('');

  $('adminTable').innerHTML = rows
    ? `<table class="admin-table"><thead><tr>
        <th>ID</th><th>标题</th><th>分组</th><th>规模</th><th>状态</th><th>操作</th>
      </tr></thead><tbody>${rows}</tbody></table>`
    : '<p class="hint">当前筛选下没有条目。</p>';
}

async function act(id, action, status) {
  if (action === 'delete' && !window.confirm(`确认删除条目 ${id}？将删除其对象并从清单移除，不可撤销。`)) return;
  $('adminStatus').textContent = `正在${action === 'delete' ? '删除' : (status === 'published' ? '上架' : '下架')} ${id} …`;
  try {
    const body = action === 'delete' ? { id } : { id, status };
    const data = await getJSON(`/api/resource/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    $('adminStatus').textContent = `${id} ${action === 'delete' ? '已删除' : `已置为 ${data.status}`}（写后校验 ${data.verified ? '通过' : '—'}）。`;
    await loadManifest();
  } catch (err) {
    $('adminStatus').textContent = `操作失败：${err.message}`;
  }
}

$('adminTable').addEventListener('click', (event) => {
  const btn = event.target.closest('button[data-act]');
  if (!btn || btn.disabled) return;
  const tr = btn.closest('tr[data-id]');
  if (!tr) return;
  act(tr.dataset.id, btn.dataset.act, btn.dataset.status);
});

// 只在人工点击时清点一次 resource/ 前缀；页面加载 / 刷新清单绝不调用。
async function calibrate() {
  if (!window.confirm('现在清点一次仓库文件吗？只会在你点的时候运行。')) return;
  $('adminStatus').textContent = '正在校准仓库…';
  try {
    const data = await getJSON('/api/resource/calibrate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    $('adminStatus').textContent =
      `校准完成：共 ${data.object_count} 个文件，清掉 ${data.deleted_orphans} 个多余文件。`;
    await loadManifest();
  } catch (err) {
    $('adminStatus').textContent = `校准失败：${err.message}`;
  }
}

$('calibrateBtn').addEventListener('click', calibrate);

$('refreshBtn').addEventListener('click', () => {
  $('adminStatus').textContent = '';
  loadManifest().catch((err) => {
    $('adminStatus').textContent = `刷新失败：${err.message}`;
  });
});
$('showDraft').addEventListener('change', render);
$('showPublished').addEventListener('change', render);

loadManifest().catch((err) => {
  $('adminSummary').textContent = `清单载入失败：${err.message}`;
});

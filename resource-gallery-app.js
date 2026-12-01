// S2 美术资源画廊页逻辑（独立产物 web/vendor/resource-gallery.js）。
// 读 R2 公开域清单 → 取该条目 assets.art 的 key → 小卡片网格 + 点击放大（灯箱）。
// 不显示 art-N 命名（序号无语义）；纯静态只读，与详情页同一公开域取数。
import { escapeHtml } from '../../shared/web-utils.js';

const R2_BASE = 'https://warehouseasset.finewinginnovation.cn';
const $ = (id) => document.getElementById(id);

function resourceUrl(key) {
  if (!key) return '';
  if (/^https?:\/\//i.test(key)) return key;
  return `${R2_BASE}/${encodeURI(key)}`;
}

async function main() {
  const app = $('app');
  const params = new URLSearchParams(location.search);
  const id = params.get('id') || '';
  // 从草稿预览点进画廊时回到预览壳，公开页点进来则回到正式条目页。
  // 不用 history.back()：画廊常在新标签打开，历史里没有来源页。
  const back = $('backLink');
  if (back && id) {
    back.href = params.get('admin') === '1'
      ? `/upload/resource/preview.html?id=${encodeURIComponent(id)}`
      : `/resource/detail.html?id=${encodeURIComponent(id)}`;
  }
  try {
    const res = await fetch(`${R2_BASE}/resource/index.json`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`清单读取失败（${res.status}）`);
    const idx = await res.json();
    const meta = (Array.isArray(idx.entries) ? idx.entries : []).find((e) => e.id === id);
    const art = (meta && Array.isArray(meta.assets && meta.assets.art)) ? meta.assets.art : [];
    document.title = `${meta ? (meta.title_zh || meta.title_en) : id} · 美术资源 · TRPG 工具库`;
    if (!meta || !art.length) {
      app.innerHTML = '<div class="error-box">该条目没有可展示的美术资源（未上传美术包）。</div>';
      return;
    }
    $('galleryTitle').textContent = meta.title_zh || meta.title_en || id;
    $('galleryCount').textContent = `共 ${art.length} 张`;
    const cards = art.map((key, i) => {
      const url = resourceUrl(key);
      return `<button type="button" class="gal-card" data-i="${i}" aria-label="放大第 ${i + 1} 张美术">
        <img src="${escapeHtml(url)}" alt="美术 ${i + 1}" loading="lazy">
      </button>`;
    }).join('');
    $('galleryGrid').innerHTML = cards;

    // 灯箱：点卡片放大，点遮罩 / 关闭按钮 / Esc 收起；左右键切换。
    const urls = art.map(resourceUrl);
    const mask = $('lightbox');
    const big = $('lightboxImg');
    const cap = $('lightboxCap');
    let cur = -1;
    const show = (i) => {
      if (i < 0 || i >= urls.length) return;
      cur = i;
      big.src = urls[i];
      cap.textContent = `${i + 1} / ${urls.length}`;
      mask.classList.add('on');
    };
    const hide = () => { mask.classList.remove('on'); big.removeAttribute('src'); cur = -1; };
    $('galleryGrid').addEventListener('click', (ev) => {
      const btn = ev.target.closest('.gal-card');
      if (btn) show(Number(btn.dataset.i));
    });
    $('lightboxClose').addEventListener('click', hide);
    mask.addEventListener('click', (ev) => { if (ev.target === mask) hide(); });
    document.addEventListener('keydown', (ev) => {
      if (!mask.classList.contains('on')) return;
      if (ev.key === 'Escape') hide();
      else if (ev.key === 'ArrowRight') show((cur + 1) % urls.length);
      else if (ev.key === 'ArrowLeft') show((cur - 1 + urls.length) % urls.length);
    });
  } catch (err) {
    app.innerHTML = `<div class="error-box">载入失败：${escapeHtml(err.message)}。请稍后刷新重试。</div>`;
  }
}

main();

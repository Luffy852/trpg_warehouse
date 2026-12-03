// S2 辅助资源子系统 · 随机表行渲染的唯一口径。
// 数据侧 rows[] 固定为 {roll, label?, text?}；columns[] 只决定表头文案与列数，
// 不参与取字段名。前端曾按 columns 数量写死两个 <td>，导致三列表的「效果」列
// 永远空白（2026-12-03 tricksters-trenchcoat 复盘）。本模块把列数→行字段的映射
// 收成一处，供页面渲染与回归测试共用。
const KEYS = Object.freeze({
  roll: ['roll', 'roll_min'],
  label: ['label', 'name'],
  detail: ['text', 'effect', 'result'],
});

function firstValue(row, keys) {
  for (const key of keys) {
    const value = row?.[key];
    if (value != null && value !== '') return value;
  }
  return '';
}

function pick(row, part) {
  return firstValue(row, KEYS[part]);
}

/** 按表头列数把一行数据摊成等长单元格数组。 */
export function rowCells(row, columns) {
  const cols = Array.isArray(columns) && columns.length ? columns : ['点数', '结果'];
  const roll = pick(row, 'roll');
  const label = pick(row, 'label');
  const detail = pick(row, 'detail');
  if (cols.length <= 2) {
    // 表头明确是「名称」时，第二列就取名称，这是另一类两列表的既定口径。
    if (/名称/.test(String(cols[1] ?? ''))) return [roll, label || detail];
    // 「点数 | 效果」这类：源表首格写作「1（红宝石）」，转 YAML 时被拆成
    // roll + label，效果文字落在 text。必须还原成「1（红宝石） | 效果文字」，
    // 否则 label || detail 会吞掉效果，表头写「效果」却只显示宝石名。
    if (label && detail) {
      const wrap = String(label).startsWith('（') ? String(label) : `（${label}）`;
      return [`${roll}${wrap}`, detail];
    }
    return [roll, label || detail];
  }
  return [roll, label, detail, ...Array(Math.max(0, cols.length - 3)).fill('')];
}

/** 掷骰结果文案：三列表显示「名称：效果」，两列表显示唯一结果。 */
export function rollResultText(row) {
  const label = String(pick(row, 'label') ?? '');
  const detail = String(pick(row, 'detail') ?? '');
  if (label && detail) return `${label}：${detail}`;
  return label || detail;
}

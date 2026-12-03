import test from 'node:test';
import assert from 'node:assert/strict';
import { rowCells, rollResultText } from './resource-table.js';

test('三列表：点数 / 名称 / 效果各自进对应单元格', () => {
  const row = {
    roll: 1,
    label: '墨爆',
    text: '幽灵般的墨水在以你为中心、半径 10 尺的区域内爆开。',
  };
  assert.deepEqual(rowCells(row, ['点数', '名称', '效果']), [
    1,
    '墨爆',
    '幽灵般的墨水在以你为中心、半径 10 尺的区域内爆开。',
  ]);
});

test('两列表回归：无 label 时结果列取 text', () => {
  assert.deepEqual(rowCells({ roll: 4, text: '骤风' }, ['d4', '效果']), [4, '骤风']);
});

test('两列表回归：有 label 时结果列取 label', () => {
  assert.deepEqual(
    rowCells({ roll: 2, label: '束缚之文', text: '速度降为 0' }, ['点数', '名称']),
    [2, '束缚之文'],
  );
});

test('掷骰结果：三列表同时给出名称与效果', () => {
  const row = { roll: 1, label: '墨爆', text: '受到 2d6 力场伤害。' };
  assert.equal(rollResultText(row), '墨爆：受到 2d6 力场伤害。');
});

test('掷骰结果：两列表仍只显示结果文本', () => {
  assert.equal(rollResultText({ roll: 4, text: '骤风' }), '骤风');
});

test('区间行仍按 roll_min 显示', () => {
  assert.equal(rowCells({ roll_min: 1, text: '低频' }, ['点数', '效果'])[0], 1);
});

// 2026-12-03 复盘：gemcrust-cookies / mimetic-bloom-disease 这类两列表，
// 源表首格是「1（红宝石）」，转 YAML 拆成 roll + label，效果落在 text。
// 旧规则 label || detail 会吞掉效果，只显示宝石名。
test('两列效果表：有 label 也有 text 时还原为「点数（名称）|效果」', () => {
  assert.deepEqual(
    rowCells(
      { roll: 1, label: '红宝石', text: '任何以近战攻击伤害你的生物受到 2 点火焰伤害。' },
      ['点数', '效果'],
    ),
    ['1（红宝石）', '任何以近战攻击伤害你的生物受到 2 点火焰伤害。'],
  );
  assert.deepEqual(
    rowCells({ roll: 2, label: '你', text: '该肢体咬击你。' }, ['点数', '效果']),
    ['2（你）', '该肢体咬击你。'],
  );
});

test('两列效果表：label 已带括号时不重复包裹', () => {
  assert.deepEqual(
    rowCells({ roll: 3, label: '（黄玉）', text: '魅力检定具有优势。' }, ['点数', '效果']),
    ['3（黄玉）', '魅力检定具有优势。'],
  );
});

test('两列名称表不受影响：表头写「名称」时仍取 label', () => {
  assert.deepEqual(
    rowCells({ roll: 2, label: '束缚之文', text: '速度降为 0' }, ['点数', '名称']),
    [2, '束缚之文'],
  );
});

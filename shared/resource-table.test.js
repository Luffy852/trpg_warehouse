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

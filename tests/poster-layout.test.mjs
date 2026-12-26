import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fitPosterText } from '../web/posterLayout.ts'

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })
const measureAt = size => line => Array.from(graphemes.segment(line)).length * size
const layout = (text, columns) => fitPosterText(text, columns * 10, 160, [10], measureAt)

test('文字海报保留段落和空行，换行兼顾英文单词和中文标点', () => {
  assert.deepEqual(layout('风起云涌。\r\n\r\nHello world', 5).lines, ['风起云涌。', '', 'Hello ', 'world'])
  assert.deepEqual(layout('风起云涌。', 4).lines, ['风起云', '涌。'])
  assert.deepEqual(layout('一本《书》', 3).lines, ['一本', '《书》'])
  assert.deepEqual(layout('Thinkflow', 4).lines, ['Thin', 'kflo', 'w'])
})

test('海报换行不会拆开组合字符、肤色、旗帜或家庭表情', () => {
  const chars = ['a\u0301', '👏🏿', '🇨🇳', '👨‍👩‍👧‍👦', '晴']
  assert.deepEqual(layout(chars.join(''), 1).lines, chars)
})

test('海报避免把最后一两个字孤立在新行，显式换行不受影响', () => {
  const text = '越过远山，和晨风说早安。'
  assert.deepEqual(fitPosterText(text, 110, 96, [10, 9], measureAt).lines, [text])
  assert.equal(fitPosterText('晨风\n晚霞', 110, 96, [10, 9], measureAt).size, 10)
})

test('空间不足时缩小字号，无法完整容纳或没有内容时拒绝导出', () => {
  assert.deepEqual(fitPosterText('晨光日记', 20, 32, [20, 10], measureAt),
    { size: 10, spacing: 16, lines: ['晨光', '日记'] })
  for (const text of ['晨光日记！', '晨\n光\n记', '晨\n光\n', ' \n ', 'a'.repeat(5000)]) {
    assert.equal(fitPosterText(text, 20, 32, [20, 10], measureAt), null)
  }
  assert.equal(fitPosterText('晴', 9, 100, [10], measureAt), null)
})

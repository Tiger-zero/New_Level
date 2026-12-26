import { test } from 'node:test'
import assert from 'node:assert/strict'
import { liveFlushDelay } from '../web/liveBatch.ts'

test('isolated edits use the short window but fast input or a pending batch keeps 35 ms', () => {
  assert.equal(liveFlushDelay(Infinity, false), 16)
  for (const gap of [0, 8, 16, 24, 34.9, 35]) assert.equal(liveFlushDelay(gap, false), 35)
  assert.equal(liveFlushDelay(35.1, false), 16)
  assert.equal(liveFlushDelay(100, true), 35)
  assert.equal(liveFlushDelay(100, false), 16)
})

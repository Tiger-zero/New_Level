import assert from 'node:assert/strict'
import test from 'node:test'
import { pool, writeTransaction } from '../server/db.mjs'

test('write capacity survives checkout failures, transaction errors and failed rollbacks', async t => {
  t.after(() => pool.end())
  const released = []
  let attempts = 0
  const connect = t.mock.method(pool, 'connect', async () => {
    const id = attempts++
    if (id < 8) throw Error('checkout failed')
    return {
      async query(sql) {
        if (sql === 'ROLLBACK' && id === 8) throw Error('connection lost')
      },
      release(discard) { released.push({ id, discard }) },
    }
  })
  const failures = await Promise.allSettled(Array.from({ length: 16 }, () =>
    writeTransaction(() => { throw Error('transaction failed') })))
  assert.deepEqual(failures.map(r => r.reason.message), [
    ...Array(8).fill('checkout failed'), ...Array(8).fill('transaction failed'),
  ])
  assert.equal(released.length, 8)
  assert.deepEqual(released.filter(r => r.discard), [{ id: 8, discard: true }])

  const ready = Promise.withResolvers()
  const writes = Array.from({ length: 12 }, () => writeTransaction(() => ready.promise))
  assert.equal(connect.mock.callCount(), 24, 'only eight further writers should check out connections')
  ready.resolve()
  await Promise.all(writes)
  assert.equal(released.length, 20)
})

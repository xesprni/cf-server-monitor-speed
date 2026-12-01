import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'
import {
  createProbeHistoryRecovery, mergeProbeHistory, probeHistorySample
} from '../src/frontend/utils/dashboardProbeHistory.js'

const start = Date.UTC(2026, 11, 1, 12)
const minute = 60_000
const config = { points: 20, hours: 2 }

test('homepage shows three IPv4 and three IPv6 probes, including a measured timeout', async () => {
  const vite = await createServer({
    configFile: false,
    appType: 'custom',
    logLevel: 'silent',
    server: { middlewareMode: true }
  })
  const originalStorage = globalThis.localStorage
  globalThis.localStorage = { getItem: () => null }
  try {
    const { useServerCardData } = await vite.ssrLoadModule('/src/frontend/composables/useServerCardData.js')
    const server = {
      ping_ct: 35, loss_ct: 0,
      ping_cu: 36, loss_cu: 0,
      ping_cm: 37, loss_cm: 0,
      ping_node_1: 70, loss_node_1: 0,
      ping_node_2: null, loss_node_2: 100,
      ping_node_3: 80, loss_node_3: 0,
      loss_node_4: false,
    }
    const sysConfig = { node_2_name: '上海联通 IPv6' }
    const card = useServerCardData({ server, sysConfig })
    const expected = ['ct', 'cu', 'cm', 'node_1', 'node_2', 'node_3']
    assert.deepEqual(card.threeNetDetails.value.map(row => row.key), expected)
    assert.deepEqual(card.pingList.value.map(row => row.key), expected)
    assert.equal(card.threeNetDetails.value[4].averageLoss, 100)
    assert.equal(card.pingList.value[4].label, sysConfig.node_2_name)

    const live = useServerCardData({ server: {
      ping_ct: 48, loss_ct: 10,
      ping: [{ ts: start, ct: 35 }], loss: [{ ts: start, ct: 0 }, { ts: start + minute, ct: 10 }]
    }, sysConfig })
    assert.equal(live.threeNetDetails.value[0].latestPing, 48)
    assert.equal(live.threeNetDetails.value[0].averageLoss, 5)

    const ipv4Only = useServerCardData({
      server: { ping_ct: 35, ping_cu: 36, ping_cm: 37, loss_bd: false }, sysConfig
    })
    assert.deepEqual(ipv4Only.threeNetDetails.value.map(row => row.key), expected.slice(0, 3))
    assert.deepEqual(ipv4Only.pingList.value.map(row => row.key), expected.slice(0, 3))

    const allReported = useServerCardData({
      server: { ...server, ping_bd: 45, loss_bd: 0, ping_node_4: 90, loss_node_4: 0 }, sysConfig
    })
    assert.equal(allReported.threeNetDetails.value.length, 6)
    assert.equal(allReported.pingList.value.length, 6)
  } finally {
    globalThis.localStorage = originalStorage
    await vite.close()
  }
})

test('live probe samples replace their time bucket and roll the two-hour grid', () => {
  const step = 6 * minute
  const lastBucket = start + 19 * step
  let history = {
    ping: Array.from({ length: 20 }, (_, index) => ({ ts: start + index * step, ct: 120 })),
    loss: Array.from({ length: 20 }, (_, index) => ({ ts: start + index * step, ct: 0 }))
  }
  history = mergeProbeHistory(history, probeHistorySample({
    ping_ct: '140', loss_ct: '0', ping_node_1: false, loss_node_1: false
  }, lastBucket + minute), config, true)
  assert.equal(history.ping[0].ts, start)
  assert.equal(history.ping.at(-1).ct, 140)
  assert.equal(history.loss.at(-1).ct, 0)
  assert.equal(history.loss.at(-1).node_1, false)
  history = mergeProbeHistory(history, probeHistorySample({
    ping_ct: 0, loss_ct: 100
  }, lastBucket + step + minute), config, true)
  assert.equal(history.ping.length, 20)
  assert.equal(history.ping[0].ts, start + step)
  assert.equal(history.ping.at(-1).ct, null)
  assert.equal(history.loss.at(-1).ct, 100)
})

test('history backfill uses sample times to fill gaps and preserves newer live points', () => {
  const step = 6 * minute
  const current = {
    ping: [{ ts: start }, { ts: start + step, sample_ts: start + 9 * minute, ct: 207 }],
    loss: [{ ts: start }, { ts: start + step, sample_ts: start + 9 * minute, ct: 0 }]
  }
  const recovered = {
    ping: [
      { ts: start - minute, sample_ts: start + 2 * minute, ct: 110 },
      { ts: start + 5 * minute, sample_ts: start + 8 * minute, ct: 154 }
    ],
    loss: [
      { ts: start - minute, sample_ts: start + 2 * minute, ct: 100 },
      { ts: start + 5 * minute, sample_ts: start + 8 * minute, ct: 100 }
    ]
  }
  const result = mergeProbeHistory(current, recovered, config)
  assert.deepEqual(result.ping.slice(-2).map(point => [point.ts, point.ct]), [[start, 110], [start + step, 207]])
  assert.deepEqual(result.loss.slice(-2).map(point => point.ct), [100, 0])
})

test('brief reconnects skip history, and a confirmed gap loads at most once per site and interruption', async () => {
  const calls = []
  const applied = []
  let finish
  const recovery = createProbeHistoryRecovery(
    (site, ts) => {
      calls.push([site, ts])
      return new Promise(resolve => { finish = resolve })
    },
    (site, result) => applied.push([site, result])
  )
  const checkpoints = ['one', 'two'].map(id => ({ id, ts: start, reportInterval: 60 }))
  recovery.interrupted(0, checkpoints)
  recovery.report(0, 'one', start)
  recovery.report(0, 'one', start + minute)
  recovery.report(0, 'two', start + minute)
  assert.deepEqual(calls, [])
  recovery.interrupted(0, checkpoints)
  const pending = recovery.report(0, 'one', start + 2 * minute)
  await Promise.resolve()
  recovery.report(0, 'two', start + 3 * minute)
  assert.deepEqual(calls, [[0, start + 2 * minute]])
  finish(['history'])
  await pending
  assert.deepEqual(applied, [[0, ['history']]])
})

test('a quiet host after one reconnect does not mask a later gap on another host', async () => {
  const calls = []
  const recovery = createProbeHistoryRecovery(async (site, ts) => { calls.push([site, ts]) }, () => {})
  const checkpoints = ['one', 'two'].map(id => ({ id, ts: start, reportInterval: 60 }))
  recovery.interrupted(0, checkpoints)
  recovery.report(0, 'one', start + minute)
  assert.deepEqual(calls, [])
  recovery.interrupted(0, [{ ...checkpoints[0], ts: start + minute }, checkpoints[1]])
  await recovery.report(0, 'one', start + 3 * minute)
  assert.deepEqual(calls, [[0, start + 3 * minute]])
})

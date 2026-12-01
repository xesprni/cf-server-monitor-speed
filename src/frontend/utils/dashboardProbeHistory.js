import { DASHBOARD_PROBE_LANES, dashboardProbePoint } from '../../utils/dashboardProbePoint.js'
import { PROBE_METRIC_FIELDS } from '../../utils/historyFields.js'
import { LATENCY_WINDOW } from './constants.js'
import { normalizeTimestamp } from './time.js'

export const hasProbeSample = data => PROBE_METRIC_FIELDS.some(field => Object.hasOwn(data, field))

function timestamp(point) {
  return normalizeTimestamp(point?.sample_ts ?? point?.ts, 0)
}

export function probeHistorySample(data, sampleTs) {
  return {
    ping: [dashboardProbePoint(data, 'ping', sampleTs, sampleTs)],
    loss: [dashboardProbePoint(data, 'loss', sampleTs, sampleTs)]
  }
}

export function mergeProbeHistory(current, incoming, config, replaceEqual = false) {
  const configuredPoints = Number(config?.points)
  const configuredHours = Number(config?.hours)
  const points = Number.isSafeInteger(configuredPoints) && configuredPoints > 0 ? configuredPoints : LATENCY_WINDOW.POINTS
  const hours = Number.isFinite(configuredHours) && configuredHours > 0 ? configuredHours : LATENCY_WINDOW.HOURS
  const grid = [current.ping, current.loss, incoming.ping, incoming.loss]
    .find(series => Array.isArray(series) && series.length >= 2)
  // Continue the server's original time grid, including its rounding to milliseconds.
  const anchor = normalizeTimestamp(grid?.[0]?.ts ?? incoming.ping?.[0]?.ts ?? incoming.loss?.[0]?.ts, 0)
  const interval = normalizeTimestamp(grid?.[1]?.ts, 0) - anchor
  const step = interval > 0 ? interval : Math.ceil(hours * 3_600_000 / points)
  const bucketOf = ts => anchor + Math.floor((ts - anchor) / step) * step

  const latest = Math.max(0, ...[current.ping, current.loss, incoming.ping, incoming.loss]
    .map(series => timestamp(series?.at(-1))))
  if (!latest) return {}

  const lastBucket = bucketOf(latest)
  const firstBucket = lastBucket - (points - 1) * step
  const mergeSeries = (previous = [], next = []) => {
    const buckets = new Map()
    const add = (point, takeEqual) => {
      const ts = timestamp(point)
      if (!ts || !DASHBOARD_PROBE_LANES.some(lane => Object.hasOwn(point, lane))) return
      const bucket = bucketOf(ts)
      if (bucket < firstBucket || bucket > lastBucket) return
      const old = buckets.get(bucket)
      const oldTs = timestamp(old)
      if (ts > oldTs || (takeEqual && ts === oldTs)) {
        buckets.set(bucket, { ...point, ts: bucket, sample_ts: ts })
      }
    }
    for (const point of previous || []) add(point, false)
    for (const point of next || []) add(point, replaceEqual)
    return Array.from({ length: points }, (_, index) => {
      const ts = firstBucket + index * step
      return buckets.get(ts) || { ts }
    })
  }
  return {
    ping: mergeSeries(current.ping, incoming.ping),
    loss: mergeSeries(current.loss, incoming.loss)
  }
}

export function createProbeHistoryRecovery(load, apply) {
  const interrupted = new Map()
  const pending = new Map()
  let active = null
  let inFlight = null
  let disposed = false

  async function drain() {
    while (!disposed && pending.size) {
      const [site, after] = pending.entries().next().value
      pending.delete(site)
      active = { site, after }
      try {
        const history = await load(site, after)
        if (!disposed) apply(site, history)
      } catch (error) {
        console.debug('[Dashboard] Probe history recovery failed', error)
      } finally {
        active = null
      }
    }
  }

  return {
    interrupted(site, servers) {
      if (servers.length) interrupted.set(site, new Map(servers.map(server => [server.id, server])))
      else interrupted.delete(site)
    },
    report(site, id, ts) {
      const checkpoints = interrupted.get(site)
      const previous = checkpoints?.get(id)
      if (!previous || ts <= previous.ts) return
      checkpoints.delete(id)
      // Jitter and brief reconnects can span part of a reporting interval.
      const reportInterval = Number(previous.reportInterval)
      const interval = (reportInterval > 0 ? reportInterval : 60) * 1000
      if (ts - previous.ts < interval * 1.5) {
        if (!checkpoints.size) interrupted.delete(site)
        return
      }
      // One refresh covers every host on this site for this interruption.
      interrupted.delete(site)
      if (active?.site === site && active.after >= ts) return inFlight
      pending.set(site, Math.max(pending.get(site) || 0, ts))
      inFlight ||= Promise.resolve().then(drain).finally(() => { inFlight = null })
      return inFlight
    },
    dispose() {
      disposed = true
      interrupted.clear()
      pending.clear()
    }
  }
}

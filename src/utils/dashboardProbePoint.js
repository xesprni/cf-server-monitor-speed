import { isDisabledProbeMetric } from './metrics.js';

export const DASHBOARD_PROBE_LANES = ['ct', 'cu', 'cm', 'bd', 'node_1', 'node_2', 'node_3', 'node_4'];

export function dashboardProbePoint(data, metric, ts, sampleTs) {
  const point = { ts };
  if (Number.isFinite(sampleTs) && sampleTs > 0) point.sample_ts = sampleTs;

  for (const lane of DASHBOARD_PROBE_LANES) {
    const field = `${metric}_${lane}`;
    if (!Object.hasOwn(data, field)) continue;
    const value = data[field];
    if (isDisabledProbeMetric(value)) {
      point[lane] = false;
      continue;
    }
    const number = value == null || value === '' ? NaN : Number(value);
    point[lane] = !Number.isFinite(number) ? null
      : metric === 'loss' ? Math.max(0, Math.min(100, Math.round(number)))
      : number > 0 ? Math.round(number) : null;
  }
  return point;
}

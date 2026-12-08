import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./metrics.js', import.meta.url), 'utf8');
const mod = { exports: {} };
new Function('module', 'exports', 'self', source)(mod, mod.exports, mod.exports);
const { OPERATIONS, MAX_SAMPLES, percentile, record, summarise, overBudget, millis } =
  /** @type {any} */ (mod.exports);

describe('millis', () => {
  it('rounds and rejects nonsense', () => {
    expect(millis(12.6)).toBe(13);
    expect(millis(-5)).toBe(0);
    expect(millis('nope')).toBe(0);
    expect(millis(undefined)).toBe(0);
  });
});

describe('percentile', () => {
  it('is nearest-rank, not interpolated', () => {
    const values = [10, 20, 30, 40, 50];
    expect(percentile(values, 0.5)).toBe(30);
    expect(percentile(values, 0.95)).toBe(50);
    expect(percentile(values, 1)).toBe(50);
    expect(percentile(values, 0)).toBe(10);
  });

  it('returns 0 for an empty series and sorts its input', () => {
    expect(percentile([], 0.95)).toBe(0);
    expect(percentile([50, 10, 30], 0.5)).toBe(30);
  });
});

describe('record', () => {
  it('does not mutate the input store', () => {
    const store = { page_read: [10] };
    const next = record(store, 'page_read', 20);
    expect(store.page_read).toEqual([10]);
    expect(next.page_read).toEqual([10, 20]);
  });

  it('ignores operations outside the whitelist', () => {
    expect(record({}, 'page_deleteEverything', 5)).toEqual({});
  });

  it('keeps a bounded tail so a long session cannot grow forever', () => {
    let store = {};
    for (let i = 0; i < MAX_SAMPLES + 20; i++) store = record(store, 'page_act', i);
    expect(store.page_act).toHaveLength(MAX_SAMPLES);
    // The newest sample survives; the oldest is what falls off.
    expect(store.page_act.at(-1)).toBe(MAX_SAMPLES + 19);
    expect(store.page_act[0]).toBe(20);
  });

  it('tolerates a corrupt store', () => {
    expect(record(null, 'page_read', 5)).toEqual({ page_read: [5] });
    expect(record({ page_read: 'nope' }, 'page_read', 5)).toEqual({ page_read: [5] });
  });
});

describe('summarise', () => {
  it('reports count/p50/p95/max and skips empty series', () => {
    const store = { page_read: [100, 200, 300, 400, 500], page_act: [] };
    expect(summarise(store)).toEqual({
      page_read: { count: 5, p50: 300, p95: 500, max: 500 },
    });
  });

  it('returns an empty object when nothing was sampled', () => {
    expect(summarise({})).toEqual({});
    expect(summarise(null)).toEqual({});
  });
});

describe('overBudget', () => {
  it('needs enough samples before it accuses a page', () => {
    expect(overBudget([9000, 9000], 1500)).toBe(false);
    expect(overBudget([9000, 9000, 9000, 9000, 9000], 1500)).toBe(true);
  });

  it('judges on p95, so a single outlier in a full series is not a regression', () => {
    const series = [...Array(19).fill(120), 9000];
    expect(overBudget(series, 1500)).toBe(false);
    expect(percentile(series, 0.95)).toBe(120);
    // With five samples the p95 rank IS the max — that is nearest-rank, and it
    // is why the minSamples guard above exists.
    expect(percentile([100, 100, 100, 100, 9000], 0.95)).toBe(9000);
  });

  it('has a defined operation list that matches the CLI verbs', () => {
    expect(OPERATIONS).toEqual(['page_read', 'page_snapshot', 'page_act', 'page_eval', 'page_open']);
  });
});

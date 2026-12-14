// Timepass Universal Agent - operation metrics
//
// A cheap ring buffer of latency samples, kept in the service worker and
// mirrored into chrome.storage.session so a restart does not lose the picture.
// It exists to answer one question honestly: "is this fast enough on real
// pages?" Without it, the performance budget in agent-lib.js is a claim rather
// than a measurement.
//
// Nothing here is telemetry: samples never leave the browser.

'use strict';

/** Storage key holding the sample buffer.
 *
 * Named distinctly from the tab registry's key because importScripts() shares
 * one global scope: two modules declaring the same top-level const is a
 * SyntaxError, not a shadowing. */
const AGENT_METRICS_KEY = 'agentMetrics';

/** How many samples a single operation keeps. */
const MAX_SAMPLES = 50;

/** Operations that get a series. Anything else is ignored, not invented. */
const OPERATIONS = ['page_read', 'page_snapshot', 'page_act', 'page_eval', 'page_open'];

/**
 * Clamp a value into an integer millisecond reading.
 *
 * @param {unknown} value
 * @returns {number}
 */
function millis(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.round(number);
}

/**
 * Nearest-rank percentile of a sorted copy of `values`.
 *
 * Nearest-rank (not interpolation) is deliberate: with a handful of samples it
 * reports a value that actually happened, which is what a budget check wants.
 *
 * @param {number[]} values
 * @param {number} fraction - 0..1
 * @returns {number} The percentile, or 0 when there are no samples.
 */
function percentile(values, fraction) {
  const clean = (Array.isArray(values) ? values : []).map(millis).sort((a, b) => a - b);
  if (clean.length === 0) return 0;
  const clamped = Math.min(1, Math.max(0, Number(fraction) || 0));
  const rank = Math.ceil(clamped * clean.length);
  return clean[Math.min(clean.length - 1, Math.max(0, rank - 1))];
}

/**
 * Record one sample, keeping the series bounded.
 *
 * @param {Record<string, number[]>} store - Current series.
 * @param {string} operation - One of OPERATIONS.
 * @param {number} ms - Elapsed milliseconds.
 * @returns {Record<string, number[]>} A new store; the input is not mutated.
 */
function record(store, operation, ms) {
  const source = store && typeof store === 'object' ? store : {};
  if (!OPERATIONS.includes(operation)) return { ...source };
  const series = Array.isArray(source[operation]) ? source[operation].slice() : [];
  series.push(millis(ms));
  const trimmed = series.length > MAX_SAMPLES ? series.slice(series.length - MAX_SAMPLES) : series;
  return { ...source, [operation]: trimmed };
}

/**
 * Summarise every series as count/p50/p95/max.
 *
 * @param {Record<string, number[]>} store
 * @returns {Record<string, {count: number, p50: number, p95: number, max: number}>}
 */
function summarise(store) {
  const source = store && typeof store === 'object' ? store : {};
  /** @type {Record<string, {count: number, p50: number, p95: number, max: number}>} */
  const out = {};
  for (const operation of OPERATIONS) {
    const series = Array.isArray(source[operation]) ? source[operation] : [];
    if (series.length === 0) continue;
    out[operation] = {
      count: series.length,
      p50: percentile(series, 0.5),
      p95: percentile(series, 0.95),
      max: Math.max(...series.map(millis)),
    };
  }
  return out;
}

/**
 * True when a series' p95 breaks the budget it was given.
 *
 * A series with too few samples is never "over budget": two slow calls are not
 * evidence about a site.
 *
 * @param {number[]} series
 * @param {number} budgetMs
 * @param {number} [minSamples] - Defaults to 5.
 * @returns {boolean}
 */
function overBudget(series, budgetMs, minSamples) {
  const values = Array.isArray(series) ? series : [];
  if (values.length < (minSamples === undefined ? 5 : minSamples)) return false;
  return percentile(values, 0.95) > millis(budgetMs);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { STORAGE_KEY: AGENT_METRICS_KEY, OPERATIONS, MAX_SAMPLES, percentile, record, summarise, overBudget, millis };
}
if (typeof self !== 'undefined') {
  self.TP_METRICS = { STORAGE_KEY: AGENT_METRICS_KEY, OPERATIONS, MAX_SAMPLES, percentile, record, summarise, overBudget, millis };
}

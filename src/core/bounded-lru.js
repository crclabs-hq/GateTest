'use strict';

/**
 * A Map that forgets its least-recently-used entry instead of growing without bound (Doctrine 4: the one home of "a
 * process-level cache with a ceiling"). Three engine caches held whatever the run touched, and the hosted engine child
 * runs with a 512 MB heap; each is a pure memo (a miss recomputes the same value), so evicting changes time, never output.
 *
 * `maxEntries` bounds the count. `maxWeight` (optional) bounds the sum of `weigh(value)` (e.g. characters of file text);
 * an entry heavier than the whole budget is not kept at all. Map keeps insertion order, so a hit re-inserts to move the
 * key to the newest end and eviction takes the first key.
 */
class BoundedLru {
  /**
   * @param {{maxEntries: number, maxWeight?: number, weigh?: (value: any) => number}} limits
   */
  constructor({ maxEntries, maxWeight = Infinity, weigh = () => 1 }) {
    this.maxEntries = Math.max(1, maxEntries | 0);
    this.maxWeight = maxWeight;
    this.weigh = weigh;
    this.map = new Map();
    this.weight = 0;
  }

  get size() { return this.map.size; }

  has(key) { return this.map.has(key); }

  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key, value) {
    if (this.map.has(key)) { this.weight -= this.weigh(this.map.get(key)); this.map.delete(key); }
    const w = this.weigh(value);
    if (w > this.maxWeight) return this;
    this.map.set(key, value);
    this.weight += w;
    while (this.map.size > this.maxEntries || this.weight > this.maxWeight) {
      const oldest = this.map.keys().next().value;
      this.weight -= this.weigh(this.map.get(oldest));
      this.map.delete(oldest);
    }
    return this;
  }

  clear() { this.map.clear(); this.weight = 0; }
}

module.exports = { BoundedLru };

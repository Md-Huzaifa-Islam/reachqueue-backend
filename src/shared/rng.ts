import { createHash } from 'node:crypto';

/**
 * Deterministic pseudo-random numbers from a string seed (mulberry32 over a SHA-256 prefix).
 * Rendering and variant choice are seeded with the enrollment + step, so a retried send,
 * the preview and the real email always pick the same spintax options and A/B variant.
 */
export function seededRandom(seed: string): () => number {
  let a = createHash('sha256').update(seed).digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Picks an item by integer weight (items with weight ≤ 0 are never picked unless all are). */
export function weightedPick<T extends { weight: number }>(items: T[], rand: () => number): T {
  if (items.length === 0) throw new Error('weightedPick: no items');
  const total = items.reduce((s, i) => s + Math.max(0, i.weight), 0);
  if (total <= 0) return items[Math.floor(rand() * items.length)]!;
  let r = rand() * total;
  for (const item of items) {
    r -= Math.max(0, item.weight);
    if (r < 0) return item;
  }
  return items[items.length - 1]!;
}

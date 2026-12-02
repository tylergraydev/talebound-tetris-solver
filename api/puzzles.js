import { Redis } from '@upstash/redis';
import { readInput, canonicalize, toCanonical, fromCanonical, checkSolution } from '../lib/puzzle.js';

// Storage layout:
//   puzzle:<key>  hash { shape, counts, solution, firstSeen, seen }
//   puzzles       sorted set of keys, scored by times seen
//   puzzles:list  cached JSON of the GET response (expires after LIST_TTL seconds)
//
// Upstash bills every command, and building the list costs one command per
// puzzle (up to 500). So the list is cached in three layers:
//   1. Vercel's CDN, through the Cache-Control header (CDN_TTL seconds)
//   2. this function instance's memory (MEM_TTL ms)
//   3. the puzzles:list key in Redis (LIST_TTL seconds), so cold instances
//      pay one GET instead of a full rebuild
// Saved solutions never change, so they are also kept in memory for good.
const redis = new Redis({
  url: process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
});

const CDN_TTL = 60;
const CDN_STALE = 600;
const MEM_TTL = 60_000;
const LIST_TTL = 300;
const LIST_KEY = 'puzzles:list';

const pkey = key => `puzzle:${key}`;

let memList = null; // { body, at }
const solutions = new Map(); // canonical key -> stored solution

async function buildList() {
  const flat = await redis.zrange('puzzles', 0, 499, { rev: true, withScores: true });
  const keys = [];
  for (let i = 0; i < flat.length; i += 2) keys.push(flat[i]);
  if (!keys.length) return { distinct: 0, puzzles: [] };
  const p = redis.pipeline();
  for (const k of keys) p.hmget(pkey(k), 'shape', 'counts', 'seen', 'firstSeen');
  p.zcard('puzzles');
  const rows = await p.exec();
  const distinct = rows.pop();
  const puzzles = keys.map((key, i) => ({ key, ...rows[i] })).filter(r => r.shape);
  return { distinct, puzzles };
}

async function getList() {
  if (memList && Date.now() - memList.at < MEM_TTL) return memList.body;
  try {
    let body = await redis.get(LIST_KEY);
    if (!body) {
      body = await buildList();
      await redis.set(LIST_KEY, body, { ex: LIST_TTL });
    }
    memList = { body, at: Date.now() };
    return body;
  } catch (e) {
    if (memList) return memList.body; // serve the last good copy if Redis is down or over quota
    throw e;
  }
}

async function list(res) {
  const body = await getList();
  res.setHeader('Cache-Control', `public, s-maxage=${CDN_TTL}, stale-while-revalidate=${CDN_STALE}`);
  res.json(body);
}

async function getSolution(key) {
  if (solutions.has(key)) return solutions.get(key);
  const stored = await redis.hget(pkey(key), 'solution');
  if (stored) solutions.set(key, stored);
  return stored;
}

async function seen(key) {
  const p = redis.pipeline();
  p.hincrby(pkey(key), 'seen', 1);
  p.zincrby('puzzles', 1, key);
  const [count] = await p.exec();
  return count;
}

export default async function handler(req, res) {
  try {
    if (req.method === 'GET') return await list(res);
    if (req.method !== 'POST') return res.status(405).json({ error: 'Use GET or POST.' });
    res.setHeader('Cache-Control', 'no-store');

    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const input = readInput(body);
    const frame = canonicalize(input);
    const stored = await getSolution(frame.key);

    if (body.action === 'lookup') {
      if (!stored) return res.json({ found: false });
      const count = await seen(frame.key);
      const placed = stored.map(p => ({ k: p.k, idx: fromCanonical(frame, p.cells) }));
      return res.json({ found: true, seen: count, placed });
    }

    if (body.action === 'save') {
      if (stored) return res.json({ saved: false, seen: await seen(frame.key) });
      checkSolution(input, body.placed);
      const solution = body.placed.map(p => ({ k: p.k, cells: toCanonical(frame, p.idx) }));
      const created = await redis.hsetnx(pkey(frame.key), 'solution', JSON.stringify(solution));
      if (!created) return res.json({ saved: false, seen: await seen(frame.key) });
      solutions.set(frame.key, solution);
      const p = redis.pipeline();
      p.hset(pkey(frame.key), {
        shape: frame.shape,
        counts: Object.fromEntries(Object.entries(input.counts).filter(([, n]) => n > 0)),
        firstSeen: Date.now(),
      });
      p.del(LIST_KEY); // new puzzle: rebuild the list on the next miss
      await p.exec();
      memList = null;
      const count = await seen(frame.key);
      return res.json({ saved: true, seen: count });
    }

    res.status(400).json({ error: 'Unknown action.' });
  } catch (e) {
    const quota = /max requests limit/i.test(e.message || '');
    res.status(quota ? 503 : 400).json({ error: quota ? 'Saved puzzles are over their usage limit right now.' : e.message || 'Request failed.' });
  }
}

import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

const DAY = 24 * 60 * 60 * 1000;

const isCount = n => Number.isSafeInteger(n) && n >= 0;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const utcDate = date => date.toISOString().slice(0, 10);

function validMetrics(metrics) {
  return isObject(metrics) && isCount(metrics.impression_count) &&
    ['like_count', 'retweet_count', 'reply_count', 'quote_count'].every(key =>
      metrics[key] === undefined || isCount(metrics[key]));
}

function validDay(day) {
  const ms = Date.parse(day);
  return typeof day === 'string' && Number.isFinite(ms) && utcDate(new Date(ms)) === day;
}

function validTimestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
}

// Fold expired gains into the baseline, so keeping only 30 days of intervals
// never lowers the all-time high water or awards the same recovery twice.
function highWater(record) {
  return record.gains.reduce((count, gain) => count + gain.impressions, record.baselineImpressions);
}

function validLedger(record, dates) {
  if (!isCount(record.baselineImpressions) || record.baselineImpressions < record.initialImpressions ||
      !Array.isArray(record.gains) ||
      (record.checkedAt !== null && !validTimestamp(record.checkedAt))) return false;
  let previousEnd = '';
  for (const gain of record.gains) {
    if (!isObject(gain) || !validTimestamp(gain.from) || !validTimestamp(gain.to) ||
        !isCount(gain.impressions) || gain.impressions === 0 || gain.from > gain.to ||
        gain.from < previousEnd || !record.checkedAt || gain.to > record.checkedAt ||
        !dates.has(gain.to.slice(0, 10))) return false;
    previousEnd = gain.to;
  }
  const high = highWater(record);
  return isCount(high) && high >= record.post.public_metrics.impression_count;
}

function validateAndUpgrade(cache) {
  if (!isObject(cache) || ![1, 2].includes(cache.version) || !isObject(cache.posts) ||
      !Array.isArray(cache.dates) || !cache.dates.every(validDay)) {
    throw new Error('Invalid creator post cache; no collection was started.');
  }
  const dates = new Set(cache.dates);
  for (const [id, record] of Object.entries(cache.posts)) {
    if (!isObject(record) || record.post?.id !== id || !Number.isFinite(Date.parse(record.post.created_at)) ||
        !validMetrics(record.post.public_metrics) || !isCount(record.initialImpressions) ||
        !record.user?.username || record.user.id !== record.post.author_id || !validDay(record.snapshotDate) ||
        !['pending', 'attempted', 'final', 'expired'].includes(record.recheckStatus) ||
        (cache.version === 1 ? !dates.has(record.snapshotDate) : !validLedger(record, dates))) {
      throw new Error('Invalid saved post record; no collection was started.');
    }
    if (cache.version === 1) {
      record.baselineImpressions = Math.max(record.initialImpressions, record.post.public_metrics.impression_count);
      record.gains = [];
      // An undated v1 reading cannot establish a measured interval.
      record.checkedAt = Number.isFinite(Date.parse(record.checkedAt)) ? new Date(record.checkedAt).toISOString() : null;
    }
  }
  if (cache.version === 1) {
    cache.version = 2;
    cache.dates = [];
  }
  return cache;
}

export function readPostCache(path) {
  if (!existsSync(path)) return { version: 2, dates: [], posts: {} };
  return validateAndUpgrade(JSON.parse(readFileSync(path, 'utf8')));
}

function retainWindow(cache, now, pageDates = []) {
  const cutoff = new Date(now.getTime() - 30 * DAY).toISOString();
  const today = utcDate(now);
  cache.dates = [...new Set([...cache.dates, today, ...pageDates])].filter(day => day >= cutoff.slice(0, 10)).sort();
  for (const [id, record] of Object.entries(cache.posts)) {
    const lastSeen = record.checkedAt ?? record.snapshotDate + 'T23:59:59.999Z';
    if (lastSeen < cutoff) {
      delete cache.posts[id];
      continue;
    }
    record.gains = record.gains.filter(gain => {
      if (gain.to >= cutoff) return true;
      record.baselineImpressions += gain.impressions;
      return false;
    });
  }
}

function observe(record, metrics, observedAt) {
  const to = observedAt.toISOString();
  if (record.checkedAt && record.checkedAt > to) {
    throw new Error('Observation predates the saved post metrics.');
  }
  const increase = metrics.impression_count - highWater(record);
  if (increase > 0) {
    if (record.checkedAt) record.gains.push({ from: record.checkedAt, to, impressions: increase });
    else record.baselineImpressions += increase;
  }
  record.post.public_metrics = metrics;
  record.checkedAt = to;
}

export function savePostCache(path, cache) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, JSON.stringify(cache, null, 2) + '\n');
  renameSync(`${path}.tmp`, path);
}

// Preserve only public posts and author details. Each positive increase carries
// both observation timestamps so consumers can require full window coverage.
export async function updatePostCache(cache, posts, usersById, now, bearerToken, save, observedAtById) {
  const observedTimes = new Map();
  const pageDates = new Set();
  const refreshedAuthors = new Map();
  for (const post of posts) {
    if (!validMetrics(post.public_metrics)) {
      throw new Error('X returned invalid initial metrics; saved rankings were not replaced.');
    }
    const user = usersById[post.author_id];
    if (!user?.username || user.id !== post.author_id ||
        (Object.hasOwn(cache.posts, post.id) && cache.posts[post.id].post.author_id !== post.author_id)) {
      throw new Error('X returned inconsistent author details; saved rankings were not replaced.');
    }
    refreshedAuthors.set(user.id, {
      id: user.id, username: user.username, profile_image_url: user.profile_image_url ?? '',
    });
    const observedAt = new Date(observedAtById?.get(post.id) ?? now.getTime());
    if (!Number.isFinite(observedAt.getTime()) || observedAt > now) throw new Error('Invalid search observation time.');
    observedTimes.set(post.id, observedAt);
    pageDates.add(utcDate(observedAt));
    const created = Date.parse(post.created_at);
    if (!Number.isFinite(created) || created > observedAt.getTime()) {
      throw new Error('X returned an invalid post creation time; saved rankings were not replaced.');
    }
  }
  if (cache.version === 1) validateAndUpgrade(cache);
  retainWindow(cache, now, pageDates);
  // All posts from one stable author ID should display the latest observed handle.
  for (const record of Object.values(cache.posts)) {
    const user = refreshedAuthors.get(record.post.author_id);
    if (user) record.user = user;
  }
  for (const post of posts) {
    const observedAt = observedTimes.get(post.id);
    if (Object.hasOwn(cache.posts, post.id)) {
      observe(cache.posts[post.id], post.public_metrics, observedAt);
      continue;
    }
    const { id, author_id, created_at, text, note_tweet, referenced_tweets, public_metrics } = post;
    cache.posts[id] = {
      post: { id, author_id, created_at, text, note_tweet, referenced_tweets, public_metrics },
      user: refreshedAuthors.get(author_id),
      snapshotDate: utcDate(observedAt),
      initialImpressions: public_metrics.impression_count,
      baselineImpressions: public_metrics.impression_count,
      gains: [],
      recheckStatus: 'pending',
      checkedAt: observedAt.toISOString(),
    };
  }

  const pending = Object.values(cache.posts).filter(record => record.recheckStatus === 'pending');
  // Each batch is reconsidered against the actual clock, so a slow earlier
  // request cannot cause a later request to cross a post's age cutoff.
  for (let offset = 0; offset < pending.length; offset += 100) {
    const checkedAt = new Date();
    let batch = pending.slice(offset, offset + 100).filter(record => {
      const age = checkedAt.getTime() - Date.parse(record.post.created_at);
      const finalAge = record.initialImpressions >= 1000 ? 3 * DAY : 2 * DAY;
      if (age >= finalAge) record.recheckStatus = 'expired';
      return record.recheckStatus === 'pending' && age >= finalAge - DAY;
    });
    if (!batch.length) continue;
    for (const record of batch) {
      record.recheckStatus = 'attempted';
      record.attemptedAt = checkedAt.toISOString();
    }
    // Persist BEFORE a potentially billable call. A failed/partial response
    // keeps the previous metrics and consumes the one attempt; no paid retries.
    save(cache);
    // Checkpoint writes take time. Drop posts that expired while saving before
    // issuing the lookup; their persisted attempted marker already prevents retry.
    batch = batch.filter(record => {
      const finalAge = record.initialImpressions >= 1000 ? 3 * DAY : 2 * DAY;
      if (Date.now() - Date.parse(record.post.created_at) < finalAge) return true;
      record.recheckStatus = 'expired';
      return false;
    });
    if (!batch.length) continue;
    const ids = batch.map(record => record.post.id);
    const params = new URLSearchParams({ ids: ids.join(','), 'tweet.fields': 'public_metrics' });
    let byId;
    try {
      const res = await fetch(`https://api.twitter.com/2/tweets?${params}`, {
        headers: { Authorization: `Bearer ${bearerToken}` },
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`X final recheck HTTP ${res.status}.`);
      const result = await res.json();
      if (!Array.isArray(result?.data) || result.errors?.length || result.data.length !== ids.length) {
        throw new Error('Incomplete final recheck.');
      }
      byId = new Map();
      for (const post of result.data) {
        const metrics = post?.public_metrics;
        if (!ids.includes(post?.id) || byId.has(post.id) || !validMetrics(metrics)) {
          throw new Error('Invalid final recheck metrics.');
        }
        byId.set(post.id, metrics);
      }
    } catch (error) {
      // Discovery is complete; an optional later observation must not discard it.
      // Preserve this entire batch's old metrics and its consumed-attempt markers.
      // Stop further paid lookups for this run. Checkpoint/write errors stay fatal.
      console.warn(`Final metrics unavailable: ${error.message} Retained saved counts; no automatic retry.`);
      break;
    }
    const observedAt = new Date();
    retainWindow(cache, observedAt);
    for (const record of batch) {
      observe(record, byId.get(record.post.id), observedAt);
      record.recheckStatus = 'final';
    }
    save(cache);
  }
  save(cache);
  return cache;
}

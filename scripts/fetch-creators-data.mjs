#!/usr/bin/env node
/**
 * Fetches $DRB attention leaders from X API v2, writes to src/_data/creators.json.
 *
 * Schedule (GitHub Actions — update-creators-data.yml):
 *   Daily at 14:00 UTC: discover posts and compare saved observations.
 *   Each period ranks only positive view gains measured wholly inside it.
 *
 * Environment variables:
 *   TWITTER_BEARER_TOKEN — X API v2 Bearer Token
 */

import { writeFileSync, readFileSync, renameSync, existsSync } from 'node:fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { addressSearchTerms, DRB_ADDRESS, fetchRecentPosts } from './x-search.mjs';
import { readPostCache, savePostCache, updatePostCache } from './creator-post-cache.mjs';

const __dirname   = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = join(__dirname, '../src/_data/creators.json');
const CACHE_PATH  = join(__dirname, '../data/creator-post-cache.json');

const BEARER_TOKEN  = process.env.TWITTER_BEARER_TOKEN;
const QUERY         = `($DRB OR "debtreliefbot:native" OR "DebtReliefBot" OR ${addressSearchTerms})`;
const addressMention = new RegExp(`\\b${DRB_ADDRESS}\\b`, 'i');
const TOP_N         = 15;
const DAY           = 86400000;
const METRIC        = 'observed-view-gains-v1';

if (!BEARER_TOKEN) {
  console.error('TWITTER_BEARER_TOKEN is required');
  process.exit(1);
}

async function fetchPosts() {
  const startTime = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const params = new URLSearchParams({
      query:          QUERY,
      max_results:    '100',
      start_time:     startTime,
      'tweet.fields': 'public_metrics,author_id,created_at,note_tweet,referenced_tweets',
      'user.fields':  'username,profile_image_url',
      expansions:     'author_id',
  });
  const data = await fetchRecentPosts(params, BEARER_TOKEN);
  return {
    posts: data.data,
    observedAtById: data.observedAtById,
    usersById: Object.fromEntries(data.includes.users.map(user => [user.id, user])),
  };
}

function hasEligibleOwnText(post) {
  if (post.referenced_tweets?.some(ref => ref.type === 'retweeted')) return false;
  const text = post.note_tweet?.text ?? post.text ?? '';
  return /(?:\$DRB\b|\bDebtReliefBot\b)/i.test(text) || addressMention.test(text);
}

function comparePosts(a, b) {
  return b.views - a.views || a.id.localeCompare(b.id, 'en');
}

function postDetail({ post, user }) {
  const ownText = post.note_tweet?.text ?? post.text;
  const characters = Array.from(typeof ownText === 'string' ? ownText.replace(/\s+/gu, ' ').trim() : '');
  const text = characters.length > 240 ? characters.slice(0, 239).join('') + '…' : characters.join('');
  return { author: user.username, text, createdAt: post.created_at, url: `https://x.com/i/web/status/${encodeURIComponent(post.id)}` };
}

function rankWindow(cache, days, asOf) {
  const end = asOf.toISOString();
  const start = new Date(asOf.getTime() - days * DAY).toISOString();
  const authors = new Map();
  let totalImpressions = 0;
  let totalPosts = 0;
  for (const { post, user, gains } of Object.values(cache.posts)) {
    // A check can straddle the window boundary. Its in-window share is unknown.
    const gain = gains.reduce((sum, observation) => {
      return observation.from >= start && observation.to <= end ? sum + observation.impressions : sum;
    }, 0);
    if (!gain) continue;
    let row = authors.get(post.author_id);
    if (!row) {
      row = { author: user.username, avatar: (user.profile_image_url || '').replace('_normal', '_200x200'),
        impressions: 0, posts: 0, contributions: [] };
      authors.set(post.author_id, row);
    }
    row.contributions.push({ id: post.id, views: gain });
    row.impressions += gain;
    row.posts++;
    totalImpressions += gain;
    totalPosts++;
  }
  const rows = [...authors.values()].sort((a, b) =>
    b.impressions - a.impressions || a.author.localeCompare(b.author));
  // The top post can come from an account below the displayed account rankings.
  const topPosts = days === 1 ? rows.flatMap(row => row.contributions).sort(comparePosts).slice(0, 3) : [];
  for (const [index, row] of rows.entries()) {
    row.pct = Math.round(row.impressions / totalImpressions * 1000) / 10;
    if (index < TOP_N) row.contributions.sort(comparePosts);
    else delete row.contributions;
  }

  // Coverage counts scheduled UTC dates ending today; interval arithmetic above
  // uses the exact trailing timestamps, including the start boundary.
  const firstScheduledDate = new Date(asOf.getTime() - (days - 1) * DAY).toISOString().slice(0, 10);
  const endDate = end.slice(0, 10);
  const coveredDays = cache.dates.filter(date => date >= firstScheduledDate && date <= endDate).length;
  return { rows, topPosts, coverage: {
    windowStart: start, windowEnd: end, startDate: start.slice(0, 10), endDate,
    expectedDays: days, coveredDays, complete: coveredDays === days, available: true,
    totalImpressions, totalAuthors: rows.length, totalPosts,
  } };
}

async function main() {
  const cache = readPostCache(CACHE_PATH);
  const previous = existsSync(OUTPUT_PATH) ? JSON.parse(readFileSync(OUTPUT_PATH, 'utf8')) : null;
  if (previous?.metric === METRIC && !existsSync(CACHE_PATH)) {
    throw new Error('Missing creator post cache for saved gain rankings.');
  }

  const { posts, usersById, observedAtById } = await fetchPosts();
  const discoveryEnded = new Date();
  console.log(`Retrieved ${posts.length} posts`);
  // Old caches admitted plain reposts and nonmatching posts. Exclude these
  // before scheduling a lookup or attributing any views to an account.
  for (const [id, record] of Object.entries(cache.posts)) {
    if (!hasEligibleOwnText(record.post)) delete cache.posts[id];
  }
  await updatePostCache(cache, posts.filter(hasEligibleOwnText), usersById, discoveryEnded, BEARER_TOKEN,
    value => savePostCache(CACHE_PATH, value), observedAtById);

  // Anchor every window to collection, independent of how long cache writes or
  // rendering take. A later follow-up response can advance the observation time.
  const updated = Object.values(cache.posts).reduce((latest, record) =>
    record.checkedAt > latest ? record.checkedAt : latest, discoveryEnded.toISOString());
  const asOf = new Date(updated);
  const snapshot = { metric: METRIC, lastUpdatedDaily: updated, lastUpdatedWeekly: updated,
    lastUpdatedMonthly: updated, periods: {}, metricRechecks: {
      unavailablePosts: Object.values(cache.posts).filter(record => record.recheckStatus === 'attempted').length,
    } };
  // Retain dated cumulative observations through the migration. The measured
  // windows below draw exclusively from the post cache's timestamped gains.
  if (previous && Object.hasOwn(previous, 'dailyHistory')) snapshot.dailyHistory = previous.dailyHistory;
  const includedPostIds = new Set();
  for (const [period, days] of [['daily', 1], ['weekly', 7], ['monthly', 30]]) {
    const { rows, topPosts, coverage } = rankWindow(cache, days, asOf);
    if (period === 'daily') {
      snapshot.topPosts24h = topPosts;
      for (const post of topPosts) includedPostIds.add(post.id);
    }
    for (const row of rows.slice(0, TOP_N)) {
      for (const post of row.contributions) includedPostIds.add(post.id);
    }
    snapshot[period] = period === 'daily' ? rows.slice(0, TOP_N) : rows;
    snapshot.periods[period] = coverage;
  }
  snapshot.postDetails = Object.fromEntries([...includedPostIds].map(id => [id, postDetail(cache.posts[id])]));
  writeFileSync(`${OUTPUT_PATH}.tmp`, JSON.stringify(snapshot, null, 2) + '\n');
  renameSync(`${OUTPUT_PATH}.tmp`, OUTPUT_PATH);
  console.log(`Saved view gains through ${updated}.`);
}

main().catch(err => { console.error(err.message); process.exit(1); });

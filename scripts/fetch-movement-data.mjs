#!/usr/bin/env node
/**
 * Fetches top $DRB / "Grok Has Money" tweets from the X API v2,
 * keeps the top 20 by engagement, and writes to src/_data/movement.json.
 *
 * Environment variables:
 *   TWITTER_BEARER_TOKEN — X API v2 Bearer Token (Basic tier or higher)
 *
 * Usage:
 *   node scripts/fetch-movement-data.mjs
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { addressSearchTerms, fetchRecentPosts } from './x-search.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = join(__dirname, '../src/_data/movement.json');

const ARCHIVE_PATH = join(__dirname, '../data/movement-post-archive.json');

const BEARER_TOKEN = process.env.TWITTER_BEARER_TOKEN;
if (!BEARER_TOKEN) {
  console.error('TWITTER_BEARER_TOKEN is required');
  process.exit(1);
}

// Search for the last 24 hours of $DRB / Grok Has Money tweets
const QUERY = `("Grok has money" OR $DRB OR "DebtReliefBot" OR ${addressSearchTerms}) -is:retweet -is:reply lang:en`;
const MAX_RESULTS = 100;
const TOP_N = 20;

async function fetchTweets() {
  const startTime = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const params = new URLSearchParams({
    query: QUERY,
    max_results: String(MAX_RESULTS),
    start_time: startTime,
    sort_order: 'relevancy',
    'tweet.fields': 'created_at,public_metrics,author_id,note_tweet,referenced_tweets',
    'user.fields': 'name,username,profile_image_url',
    expansions: 'author_id',
  });

  return fetchRecentPosts(params, BEARER_TOKEN);
}

async function main() {
  console.log('Fetching movement data from X API...');
  console.log('Query:', QUERY);

  // A failed or partial lookup must not erase the last successful observation
  // or advance its timestamp. The CLI catch reports failure without another call.
  const previousFile = existsSync(ARCHIVE_PATH) ? ARCHIVE_PATH : OUTPUT_PATH;
  const previous = existsSync(previousFile) ? JSON.parse(readFileSync(previousFile, 'utf8')).posts : [];
  if (!Array.isArray(previous)) throw new Error('Invalid saved Movement archive');
  const { data: postsToRead, includes: { users } } = await fetchTweets();
  const usersById = new Map(users.map(user => [user.id, user]));
  for (const tweet of postsToRead) {
    const user = usersById.get(tweet.author_id);
    if (!/^\d+$/.test(tweet.id)
        || typeof tweet.text !== 'string' || typeof tweet.created_at !== 'string' || !Number.isFinite(Date.parse(tweet.created_at))
        || !user || typeof user.username !== 'string' || !/^[A-Za-z0-9_]{1,15}$/.test(user.username)
        || !tweet.public_metrics || ['like_count', 'retweet_count', 'reply_count', 'quote_count'].some(key =>
          !Number.isSafeInteger(tweet.public_metrics[key]) || tweet.public_metrics[key] < 0)) {
      throw new Error('Incomplete X post or author; saved Movement data retained');
    }
  }

  console.log(`Retrieved ${postsToRead.length} tweets`);

  const collected = postsToRead
    .filter(tweet => !tweet.referenced_tweets?.some(ref => ref.type === 'retweeted'))
    .map(tweet => {
      const user = usersById.get(tweet.author_id);
      const m = tweet.public_metrics ?? {};
      const engagement =
        (m.like_count     ?? 0) +
        (m.retweet_count  ?? 0) +
        (m.reply_count    ?? 0) +
        (m.quote_count    ?? 0);

      // Use _normal (48px) avatar; upgrade to _200x200 for better quality
      const avatar = (user.profile_image_url ?? '').replace('_normal', '_200x200');

      return {
        id: tweet.id,
        text: tweet.note_tweet?.text || tweet.text,
        authorName: user.name ?? 'Unknown',
        authorUsername: user.username ?? 'unknown',
        authorAvatar: avatar,
        createdAt: tweet.created_at ?? new Date().toISOString(),
        likes: m.like_count     ?? 0,
        retweets: m.retweet_count  ?? 0,
        replies: m.reply_count    ?? 0,
        quotes: m.quote_count    ?? 0,
        engagement,
        url: `https://x.com/${user.username}/status/${tweet.id}`,
      };
    })
    .sort((a, b) => b.engagement - a.engagement);

  const posts = collected.slice(0, TOP_N);
  const now = new Date();
  const lastUpdated = now.toISOString();
  const output = { lastUpdated, posts };
  const cutoff = now.getTime() - 30 * 24 * 60 * 60 * 1000;
  const byId = new Map();
  for (const row of [...previous, ...collected]) {
    if (Date.parse(row.createdAt) >= cutoff) byId.set(row.id, row);
  }
  const archive = { lastUpdated, posts: [...byId.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)) };
  writeFileSync(ARCHIVE_PATH, JSON.stringify(archive, null, 2) + '\n');

  writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2) + '\n');
  console.log(`Written ${posts.length} posts to ${OUTPUT_PATH}`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

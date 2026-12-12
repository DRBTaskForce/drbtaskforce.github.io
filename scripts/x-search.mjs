export const DRB_ADDRESS = '0x3ec2156d4c0a9cbdab4a016633b7bcf6a8d68ea2';
export const addressSearchTerms = `"${DRB_ADDRESS}" OR "base:${DRB_ADDRESS}"`;

const MALFORMED_RESPONSE = 'X returned an incomplete or malformed search response; saved data was not replaced.';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Collect a complete, deduplicated search before the leaderboard publishes data.
// Stop rather than publish partial rankings if the API fails or loops.
export async function fetchRecentPosts(searchParams, bearerToken) {
  const posts = new Map();
  const observedAtById = new Map();
  const users = new Map();
  const cursors = new Set();
  let nextToken;

  do {
    const params = new URLSearchParams(searchParams);
    if (nextToken !== undefined) params.set('next_token', nextToken);
    const res = await fetch(`https://api.twitter.com/2/tweets/search/recent?${params}`, {
      headers: { Authorization: `Bearer ${bearerToken}` },
      signal: AbortSignal.timeout(30_000),
    });
    const receivedAt = new Date(Date.now()).toISOString();
    if (!res.ok) throw new Error(`X API HTTP ${res.status}; saved data was not replaced.`);
    let page;
    try {
      page = await res.json();
    } catch {
      throw new Error(MALFORMED_RESPONSE);
    }

    if (!isRecord(page)) throw new Error(MALFORMED_RESPONSE);
    const { data: results, meta, includes, errors } = page;
    if ((meta !== undefined && !isRecord(meta)) ||
        (includes !== undefined && !isRecord(includes)) ||
        (errors !== undefined && (!Array.isArray(errors) || errors.length > 0))) {
      throw new Error(MALFORMED_RESPONSE);
    }
    const resultCount = meta?.result_count;
    const pageUsers = includes?.users;
    if ((!Array.isArray(results) && !(results === undefined && resultCount === 0)) ||
        (resultCount !== undefined && resultCount !== (results?.length ?? 0)) ||
        (pageUsers !== undefined && !Array.isArray(pageUsers))) {
      throw new Error(MALFORMED_RESPONSE);
    }

    nextToken = meta?.next_token;
    if (nextToken !== undefined) {
      if (typeof nextToken !== 'string' || !nextToken || /\s/.test(nextToken) || cursors.has(nextToken)) {
        throw new Error('X returned an invalid or repeated pagination cursor; saved data was not replaced.');
      }
      cursors.add(nextToken);
    }

    for (const post of results ?? []) {
      if (!post || typeof post.id !== 'string' || !post.id) {
        throw new Error('X returned a post without an ID; saved data was not replaced.');
      }
      if (typeof post.author_id !== 'string' || !post.author_id ||
          !isRecord(post.public_metrics)) {
        throw new Error('X returned a post without author or metrics data; saved data was not replaced.');
      }
      // Repeated results must not add another contribution to attention totals.
      if (!posts.has(post.id)) {
        posts.set(post.id, post);
        observedAtById.set(post.id, receivedAt);
      }
    }
    for (const user of pageUsers ?? []) {
      if (!user || typeof user.id !== 'string' || !user.id) throw new Error(MALFORMED_RESPONSE);
      users.set(user.id, user);
    }
  } while (nextToken !== undefined);

  for (const post of posts.values()) {
    const author = users.get(post.author_id);
    if (!author || typeof author.username !== 'string' || !author.username.trim()) {
      throw new Error('X returned incomplete author details; saved data was not replaced.');
    }
  }
  return { data: [...posts.values()], includes: { users: [...users.values()] }, observedAtById };
}

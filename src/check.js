/**
 * `npx vk-mcp-server --check` — tells the user what their token actually is and
 * what it can do, before they wonder why half the tools answer with errors.
 *
 * VK has three kinds of token that look identical in a config file but differ
 * enormously in reach: a user token, a community token and a service token. The
 * failure mode is confusing — the server starts fine, some tools work, others
 * return codes like 1051 or 28 — so this probes a few cheap methods and reports
 * the shape of what you have.
 */

import { parseTokens } from './tokens.js';

const VK_API_VERSION = '5.199';
const VK_API_BASE = process.env.VK_API_BASE || 'https://api.vk.com/method';

async function call(token, method, params = {}) {
  const response = await fetch(`${VK_API_BASE}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...params, access_token: token, v: VK_API_VERSION }).toString(),
    signal: AbortSignal.timeout(15000),
  });
  return response.json();
}

const OK = '✓';
const NO = '✗';

// The codes VK uses for "this kind of token may not call this method" — the
// ones on which the server repeats a read with VK_SERVICE_KEY.
const WRONG_TOKEN_KIND = new Set([27, 1051]);

/** Says what the token is and whom it acts as; the kind, or null when VK rejected it. */
async function identify(token) {
  // users.get with no arguments returns the token owner — the cheapest way to
  // learn whether this is a user token and who it belongs to.
  const self = await call(token, 'users.get');

  if (self.error) {
    const { error_code: code, error_msg: msg } = self.error;
    console.error(`${NO} VK rejected the token: error ${code} — ${msg}\n`);
    if (code === 5) {
      // Not `--login`: it reissues only VK ID tokens, which cannot post.
      console.error('   The token expired or was revoked — or was pasted with quotes, spaces or a trailing comment.');
      console.error('   Check it is the whole token; if so, create a fresh one where it came from');
      console.error('   (a community token: the community → Manage → API usage → Access tokens).');
    }
    else if (code === 8) console.error('   The app that issued this token is blocked. Create your own app at https://vk.com/editapp?act=create and issue a fresh token.');
    else if (code === 1051 || code === 28) console.error('   This looks like a service token, which cannot call user methods.');
    return null;
  }

  let kind = 'unknown';
  if (Array.isArray(self.response) && self.response.length) {
    const me = self.response[0];
    // A vk2.a… token comes from VK ID, which issues it to sign you in. It reads
    // public data and answers 1051 to most of the rest, and no scope changes
    // that — VK retired the flow that produced full user tokens. Saying so here
    // saves discovering it one tool at a time.
    kind = token.startsWith('vk2.') ? 'vkid' : 'user';
    const label = kind === 'vkid' ? 'VK ID token' : 'User token';
    console.error(`${OK} ${label} — acting as ${me.first_name} ${me.last_name} (id ${me.id})`);
    if (kind === 'vkid') {
      console.error('   Signs you in and reads public data. It cannot post, edit or upload:');
      console.error('   VK closed those methods to this kind of token. For writing, use a');
      console.error('   community token (Manage → API usage → Access tokens).');
    }
  } else {
    // A community token answers users.get with an empty array; groups.getById
    // with no arguments then names the community it belongs to.
    const group = await call(token, 'groups.getById');
    const found = group.response?.groups?.[0] || group.response?.[0];
    if (found) {
      kind = 'community';
      console.error(`${OK} Community token — acting as "${found.name}" (id ${found.id})`);
    } else {
      kind = 'service';
      console.error(`${OK} Service token — public data only`);
    }
  }
  return kind;
}

export async function runCheck() {
  const serviceKey = process.env.VK_SERVICE_KEY;
  const tokens = parseTokens(process.env.VK_ACCESS_TOKEN);
  if (tokens.length > 1) return checkSeveral(tokens, serviceKey);
  // A service key on its own is checked as the token: it is what calls go out with.
  const token = tokens[0] || serviceKey;
  const fallback = tokens.length && serviceKey ? serviceKey : null;

  if (!token) {
    console.error(`${NO} VK_ACCESS_TOKEN is not set.`);
    console.error('   A community token takes three clicks: community → Manage → API usage → Access tokens.');
    console.error('   Guide: https://github.com/bulatko/vk-mcp-server/blob/master/docs/SETUP.md');
    process.exit(1);
  }

  console.error(`Checking token (${token.length} characters)…\n`);

  const kind = await identify(token);
  if (!kind) process.exit(1);

  // Probe what the token can actually reach. Each of these is a read, and each
  // one maps to a group of tools the user would otherwise find broken by trial.
  // Every probe reads something public, so a failure means the token, not the
  // target. Covering only a few of these was worse than useless: a service
  // token passed "read public profiles and walls" and the user concluded that
  // reading worked, then met a refusal on photos or reactions later.
  const probes = [
    ['read public profiles and communities', 'users.get', { user_ids: 'durov' }, 'vk_users_get, vk_groups_get_by_id'],
    // Separate from profiles: a community token reads profiles and is refused walls.
    ['read walls', 'wall.get', { owner_id: -166562603, count: 1 }, 'vk_wall_get'],
    ['read individual posts by id', 'wall.getById', { posts: '-166562603_1' }, 'vk_wall_get_by_id'],
    ['read photos', 'photos.get', { owner_id: -166562603, album_id: 'wall', count: 1 }, 'vk_photos_get'],
    ['see who reacted to a post', 'likes.getList', { type: 'post', owner_id: -166562603, item_id: 1, count: 1 }, 'vk_likes_get'],
    ['search users and communities', 'groups.search', { q: 'test', count: 1 }, 'vk_users_search, vk_groups_search'],
    ['list community members', 'groups.getMembers', { group_id: 'apiclub', count: 1 }, 'vk_groups_get_members'],
    ['read your communities', 'groups.get', { count: 1 }, 'vk_groups_get'],
    ['read your friends', 'friends.get', { count: 1 }, 'vk_friends_get'],
    ['read your newsfeed', 'newsfeed.get', { count: 1 }, 'vk_newsfeed_get'],
    // Only a community token has an inbox; the service key cannot stand in here.
    ['read community messages', 'messages.getConversations', { count: 1 }, 'vk_messages_get_conversations, vk_messages_get_history'],
  ];

  if (fallback) {
    console.error(`${OK} VK_SERVICE_KEY set — reads this token is refused are retried with it`);
  }

  console.error('\nWhat this token can do:\n');
  const blocked = [];
  for (const [label, method, params, tools] of probes) {
    let result = await call(token, method, params);
    // Mirror the server: a refusal by token kind goes to the service key.
    if (result.error && fallback && WRONG_TOKEN_KIND.has(result.error.error_code)) {
      const viaKey = await call(fallback, method, params);
      if (!viaKey.error) {
        console.error(`  ${OK} ${label}  (with the service key)`);
        continue;
      }
    }
    if (result.error) {
      const { error_code: code } = result.error;
      // 15 does not distinguish "this community hides the data" from "a token
      // of this kind never sees it" — VK returns the same refusal for both, so
      // saying which one it is would be a guess.
      const note = code === 15 ? ' — hidden by the community, or by this token kind' : '';
      console.error(`  ${NO} ${label}  (${tools})${note}`);
      blocked.push({ label, code, msg: result.error.error_msg });
    } else {
      console.error(`  ${OK} ${label}`);
    }
  }
  console.error(`  ? read community statistics  (vk_stats_get) — not probed: it needs`);
  console.error('    admin rights on a specific community, so any answer here would mislead');

  if (blocked.length) {
    console.error('\nWhy some of those are unavailable:');
    const seen = new Set();
    for (const b of blocked) {
      if (seen.has(b.code)) continue;
      seen.add(b.code);
      console.error(`  error ${b.code}: ${b.msg}`);
    }
    if (kind === 'service') {
      console.error('\n  A service key reads public profiles, walls, community info and visible');
      console.error('  member lists, and nothing else. To post, add a community token as');
      console.error('  VK_ACCESS_TOKEN and keep this key as VK_SERVICE_KEY.');
    } else if (kind === 'vkid') {
      console.error('\n  Error 1051 here is not about scopes. VK ID issues this token to sign');
      console.error('  you in, and keeps most API methods closed to it; the flow that granted');
      console.error('  full user tokens is retired. Nothing you add to the request will open');
      console.error('  them. A community token is the way to read and write as a community.');
    } else if (kind === 'community') {
      console.error('\n  Community tokens act as the community: they post, comment, publish');
      console.error('  stories and handle messages, and VK refuses them reads like walls,');
      console.error('  likes or search (error 27). That is VK, not a misconfiguration.');
      if (!fallback) {
        console.error('  Set VK_SERVICE_KEY as well and the server reads walls with the key.');
      }
    } else {
      console.error('\n  Re-issue the token with the missing scopes (wall, friends, groups, photos, stats).');
    }
  }

  // Writing is never probed: doing so would post, edit or delete something.
  console.error('\nWrite tools (posting, editing, deleting) are not probed — that would');
  console.error('change something on VK. Try them on a community you own.');
}

/**
 * Several tokens, one per community: a block per token saying what it is and
 * whom it acts as. What each reaches is left to a check of that token alone —
 * a hundred communities would otherwise make a thousand requests.
 */
async function checkSeveral(tokens, serviceKey) {
  console.error(`Checking ${tokens.length} tokens…`);
  let rejected = 0;
  for (const [i, token] of tokens.entries()) {
    console.error(`\nToken ${i + 1} of ${tokens.length} (${token.length} characters):`);
    if (!(await identify(token))) rejected += 1;
  }
  if (serviceKey) {
    console.error(`\n${OK} VK_SERVICE_KEY set — reads a token is refused are retried with it`);
  }
  console.error('\nWhat each token reaches is not probed here: run --check with');
  console.error('VK_ACCESS_TOKEN set to one of them to see that.');
  if (rejected) process.exit(1);
}

#!/usr/bin/env node
/**
 * VK MCP Server
 *
 * Model Context Protocol server для VK (ВКонтакте) API
 * Позволяет AI-ассистентам взаимодействовать с VK через стандартизированный интерфейс
 */

import { Server } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createRequire } from 'node:module';
import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { CommunityEvents, DEFAULT_EVENT_TYPES, WAIT_SECONDS } from './events.js';
import { parseTokens } from './tokens.js';

// Single source of truth for the version — announcing a hardcoded one drifts.
const { version: VERSION } = createRequire(import.meta.url)('../package.json');

// ============================================
// VK CLIENT
// ============================================

const VK_API_VERSION = '5.199';
// Override for tests and for users behind API mirrors/proxies
const VK_API_BASE = process.env.VK_API_BASE || 'https://api.vk.com/method';

const REQUEST_TIMEOUT_MS = Number(process.env.VK_TIMEOUT_MS) || 30000;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 500;

// https://dev.vk.com/reference/errors
const VK_ERROR_RATE_LIMIT = 6;
const VK_ERROR_CAPTCHA = 14;

/**
 * VK error codes say what went wrong but never what to do about it, and several
 * of them look identical from the outside ("it just stopped working") while
 * having completely different fixes. These hints are what turns a support
 * question into something the user can act on themselves.
 */
const ERROR_HINTS = {
  // Not `--login`: it reissues only VK ID tokens, which cannot post, so for a
  // community token it led nowhere. And a token pasted with quotes or a trailing
  // comment fails exactly like a revoked one.
  5:
    'VK does not accept this token: it was revoked, deleted or replaced by a newer one — or it was pasted with quotes, spaces or a trailing comment. ' +
    'Check it is the whole token and nothing else; if so, create a fresh one where it came from (a community token: the community → Manage → API usage → Access tokens).',
  7: 'The token lacks the permission this method needs. Re-issue it including the relevant scope (wall, photos, groups, friends or stats).',
  8:
    'This usually means the VK app that issued the token has been blocked — every token from a blocked app fails this way, however valid it looks. ' +
    'Create your own Standalone app at https://vk.com/editapp?act=create and issue a fresh token from it.',
  15: 'Access denied. The owner may have restricted this data (a private profile, or a community that hides its members), or the token belongs to an account without the rights to see it.',
  17: 'VK wants the account validated. Sign in to vk.com in a browser, complete the check, then retry.',
  18: 'That user is deleted or banned.',
  // Checked against the live API (a community token with every right ticked):
  // it posts, comments, publishes stories and handles messages, and is refused
  // reading walls, editing or deleting posts, wall photo uploads and statistics.
  // VK keeps those for user tokens, which it no longer issues to new apps.
  27:
    'A community token cannot call this method. It can post, comment, publish stories and handle community messages, ' +
    'but VK keeps reading walls, editing or deleting posts, uploading wall photos and statistics for user tokens. ' +
    'For reads, also set VK_SERVICE_KEY (the service key from your VK app page): the server then makes them with the key.',
  28:
    'This method needs a community token; neither a service key nor a VK ID token can call it. ' +
    'Create one in the community you want to act as: Manage → API usage → Access tokens, ticking wall and photos.',
  29: 'The per-method quota for this token is used up. Wait, or spread the calls out.',
  100: 'VK rejected one of the parameters. Check IDs and required arguments — community IDs are positive here, wall owner IDs are negative.',
  113: 'No such user ID.',
  203: 'Access to that community is denied for this token.',
  214: 'Posting to that wall is denied — the token needs the wall scope and the account needs the right to post there.',
  901: 'This person has not allowed the community to message them. VK only lets a community write to people who wrote to it first or allowed its messages; the conversation has to start on their side.',
  902: 'This person\'s privacy settings do not accept messages from the community. Only they can change that.',
  // The most misleading code VK returns. It does not mean the account is wrong
  // or the scope is missing: it means the token's issuer is not allowed to call
  // this method at all. Both kinds we can obtain hit it — a service key, and a
  // VK ID token from `--login`, which VK issues for signing in rather than for
  // the API. There is no scope to add and no flag to flip; the answer is a
  // community token, which reaches the writes a community makes (see 27).
  1051:
    'This method is closed to the kind of token that made the call. ' +
    'A service key only reads public data, and a VK ID token (vk2.a…, what `--login` returns) signs you in but cannot call most API methods — VK retired the flow that issued full user tokens. ' +
    'To post, use a community token instead: open a community you manage → Manage → API usage → Access tokens → Create token. ' +
    'It posts, comments, publishes stories and handles messages as that community; editing, deleting and wall photo uploads stay closed to it.',
};

/**
 * Raised on the first tool call when no token is configured. The server itself
 * starts fine without one — see the note above the startup check — so this is
 * where a missing token has to be explained, and it has to be explained to
 * whoever is reading the chat, not to a terminal nobody is watching.
 */
const NO_TOKEN_MESSAGE =
  'No VK token configured. To post, comment and answer messages, set VK_ACCESS_TOKEN to a community token: ' +
  'a community you manage → Manage → API usage → Access tokens → Create token. ' +
  'For public reads alone, VK_SERVICE_KEY (the service key of your VK app) is enough. ' +
  'Guide: https://github.com/bulatko/vk-mcp-server/blob/master/docs/SETUP.md. ' +
  'Listing tools works without a token; calling them does not.';

/**
 * Subcodes override the code-level hint where they mean something more
 * specific. 1130 is the one that catches people out: the token is valid, the
 * account is fine, and it still fails — because VK bound it to the IP that
 * authorised, and this server is somewhere else.
 */
const ERROR_SUBCODE_HINTS = {
  1130:
    'VK bound this token to the IP address that authorised it, and requests are now coming from a different one. ' +
    'This happens when the server runs on one machine (a VPS, say) and the browser that signed in is on another. ' +
    'Either obtain the token from the machine that will run the server, or use a community token — those are created ' +
    'in the community settings and are not tied to a browser session.',
};

/**
 * A community with its messages switched off answers the inbox methods with an
 * access error whose code-level hint would blame someone's privacy settings.
 * Only the text tells the two apart (seen on the live API by windbit's fork).
 */
const MESSAGES_OFF = /messages (are|is) disabled/i;
const MESSAGES_OFF_HINT =
  'Community messages are switched off. Turn them on in the community: Manage → Messages → Community messages, then retry.';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Codes that mean "this kind of token may not call this method" — not that the
 * request was wrong, and not that anything happened. 27: a community token
 * asked for a user method (reading a wall, say). 1051: a VK ID token asked for
 * a method VK keeps from it. Both are refusals before execution, which is what
 * makes it safe to put the same request to the other token.
 */
const WRONG_TOKEN_KIND = new Set([27, 1051]);

class VKClient {
  /**
   * @param accessToken the token the user acts with — usually a community
   *   token, which posts, comments and handles messages but cannot read walls
   * @param serviceKey optional app service key, which reads public data and
   *   nothing else. With both set, reads the first one is refused go to the key
   */
  constructor(accessToken, serviceKey) {
    this.accessToken = accessToken;
    this.serviceKey = serviceKey;
    this.apiVersion = VK_API_VERSION;
    /** Methods the access token was refused and the service key answered. */
    this.servedByKey = new Set();
  }

  async call(method, params = {}) {
    // Every path to VK goes through here, including the two-step photo upload,
    // so one check covers the whole tool surface.
    if (!this.accessToken && !this.serviceKey) throw new Error(NO_TOKEN_MESSAGE);
    if (!this.accessToken) return this.request(method, params, this.serviceKey);
    if (this.serviceKey && this.servedByKey.has(method)) {
      return this.request(method, params, this.serviceKey);
    }

    try {
      return await this.request(method, params, this.accessToken);
    } catch (error) {
      if (!this.serviceKey || !WRONG_TOKEN_KIND.has(error.vkCode)) throw error;
      let result;
      try {
        result = await this.request(method, params, this.serviceKey);
      } catch (keyError) {
        // The key cannot do it either: a write, or one of the reads VK closes
        // to service keys too (search, likes, photos). The first refusal is the
        // one that explains the token; say the key was tried, or the hint to
        // set it reads as advice already followed.
        if (WRONG_TOKEN_KIND.has(keyError.vkCode) || keyError.vkCode === 28) {
          error.message +=
            ` VK_SERVICE_KEY is set and was refused too (error ${keyError.vkCode}): ` +
            'no token VK issues to new apps reaches this method.';
        }
        throw error;
      }
      this.servedByKey.add(method);
      return result;
    }
  }

  async request(method, params, token, attempt = 0) {
    const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null));
    const body = new URLSearchParams({
      ...clean,
      access_token: token,
      v: this.apiVersion,
    });

    let response;
    try {
      response = await fetch(`${VK_API_BASE}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new Error(`VK API request timed out after ${REQUEST_TIMEOUT_MS}ms: ${method}`);
      }
      throw err;
    }

    if (!response.ok) {
      throw new Error(`VK API HTTP ${response.status} ${response.statusText} for ${method}`);
    }

    const data = await response.json();

    if (data.error) {
      const { error_code: code, error_msg: msg } = data.error;

      // 6 = too many requests per second. VK's limit is low (a few calls per
      // second), so a burst of tool calls hits it routinely; back off and retry
      // rather than surfacing a failure the caller can do nothing about.
      if (code === VK_ERROR_RATE_LIMIT && attempt < MAX_RETRIES) {
        await sleep(RETRY_BASE_MS * 2 ** attempt);
        return this.request(method, params, token, attempt + 1);
      }

      if (code === VK_ERROR_CAPTCHA) {
        throw new Error(
          `VK API Error ${code}: ${msg}. VK is asking for a captcha, which this ` +
            'server cannot solve. Retry later, or slow down the request rate.'
        );
      }

      const hint = MESSAGES_OFF.test(msg)
        ? MESSAGES_OFF_HINT
        : ERROR_SUBCODE_HINTS[data.error.error_subcode] || ERROR_HINTS[code];
      const error = new Error(`VK API Error ${code}: ${msg}${hint ? ` — ${hint}` : ''}`);
      error.vkCode = code;
      throw error;
    }

    return data.response;
  }

  // Users
  usersGet(params) { return this.call('users.get', params); }
  usersSearch(params) { return this.call('users.search', params); }

  // Wall
  wallGet(params) { return this.call('wall.get', params); }
  wallGetById(params) { return this.call('wall.getById', params); }
  wallPost(params) { return this.call('wall.post', params); }
  wallEdit(params) { return this.call('wall.edit', params); }
  wallDelete(params) { return this.call('wall.delete', params); }
  wallCreateComment(params) { return this.call('wall.createComment', params); }

  // Groups
  groupsGet(params) { return this.call('groups.get', { ...params, extended: 1 }); }
  groupsGetById(params) { return this.call('groups.getById', params); }
  groupsGetMembers(params) { return this.call('groups.getMembers', params); }
  groupsSearch(params) { return this.call('groups.search', params); }
  groupsJoin(params) { return this.call('groups.join', params); }

  // Friends
  friendsGet(params) { return this.call('friends.get', params); }

  // Newsfeed
  newsfeedGet(params) { return this.call('newsfeed.get', params); }

  // Stats
  statsGet(params) { return this.call('stats.get', params); }

  // Likes
  likesGetList(params) { return this.call('likes.getList', params); }

  // Photos
  photosGet(params) { return this.call('photos.get', params); }
  photosGetWallUploadServer(params) { return this.call('photos.getWallUploadServer', params); }
  photosSaveWallPhoto(params) { return this.call('photos.saveWallPhoto', params); }

  async uploadPhoto(uploadUrl, imageSource) {
    let blob;
    let filename = 'photo.jpg';

    if (imageSource.startsWith('http://') || imageSource.startsWith('https://')) {
      const resp = await fetch(imageSource);
      if (!resp.ok) throw new Error(`Failed to download image: ${resp.status}`);
      const contentType = resp.headers.get('content-type') || 'image/jpeg';
      const ext = contentType.includes('png') ? 'png' : contentType.includes('gif') ? 'gif' : 'jpg';
      filename = `photo.${ext}`;
      blob = await resp.blob();
    } else {
      const { readFile } = await import('node:fs/promises');
      const buffer = await readFile(imageSource);
      const ext = imageSource.split('.').pop() || 'jpg';
      filename = `photo.${ext}`;
      blob = new Blob([buffer], { type: `image/${ext === 'jpg' ? 'jpeg' : ext}` });
    }

    const formData = new FormData();
    formData.append('photo', blob, filename);

    const resp = await fetch(uploadUrl, { method: 'POST', body: formData });
    const data = await resp.json();

    if (!data.photo || data.photo === '[]') {
      throw new Error('Photo upload failed: empty response from VK upload server');
    }

    return data;
  }

  // Stories
  storiesGetPhotoUploadServer(params) { return this.call('stories.getPhotoUploadServer', params); }
  storiesGetVideoUploadServer(params) { return this.call('stories.getVideoUploadServer', params); }
  storiesSave(params) { return this.call('stories.save', params); }

  // Messages
  messagesGetConversations(params) { return this.call('messages.getConversations', params); }
  messagesGetHistory(params) { return this.call('messages.getHistory', params); }
  messagesSend(params) { return this.call('messages.send', params); }
  messagesMarkAsRead(params) { return this.call('messages.markAsRead', params); }

  async uploadStoryFile(uploadUrl, fileSource, fieldName = 'file') {
    let blob;
    let filename;

    if (fileSource.startsWith('http://') || fileSource.startsWith('https://')) {
      const resp = await fetch(fileSource);
      if (!resp.ok) throw new Error(`Failed to download file: ${resp.status}`);
      const contentType = resp.headers.get('content-type') || 'application/octet-stream';
      const ext = contentType.includes('png') ? 'png'
        : contentType.includes('gif') ? 'gif'
        : contentType.includes('mp4') ? 'mp4'
        : contentType.includes('jpeg') || contentType.includes('jpg') ? 'jpg'
        : fileSource.split('.').pop() || 'bin';
      filename = `story.${ext}`;
      blob = await resp.blob();
    } else {
      const { readFile } = await import('node:fs/promises');
      const buffer = await readFile(fileSource);
      const ext = fileSource.split('.').pop() || 'bin';
      filename = `story.${ext}`;
      const mimeMap = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', mp4: 'video/mp4' };
      blob = new Blob([buffer], { type: mimeMap[ext.toLowerCase()] || 'application/octet-stream' });
    }

    const formData = new FormData();
    formData.append(fieldName, blob, filename);

    const resp = await fetch(uploadUrl, { method: 'POST', body: formData });
    if (!resp.ok) throw new Error(`Story upload failed: ${resp.status} ${resp.statusText}`);
    return resp.json();
  }
}

// ============================================
// SETUP
// ============================================

// Subcommands run instead of the server, so they come before the token check.
if (process.argv.includes('--login')) {
  const { runLogin } = await import('./login.js');
  await runLogin().catch((error) => {
    console.error(`Login failed: ${error.message}`);
    process.exit(1);
  });
  process.exit(0);
}

if (process.argv.includes('--check')) {
  const { runCheck } = await import('./check.js');
  await runCheck().catch((error) => {
    console.error(`Check failed: ${error.message}`);
    process.exit(1);
  });
  process.exit(0);
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.error(`vk-mcp-server ${VERSION} — MCP server for the VK API

Usage:
  npx vk-mcp-server                 run the MCP server (needs VK_ACCESS_TOKEN to call tools)
  npx vk-mcp-server --login <APP_ID>  sign in through VK ID: public reads only; to post,
                                    use a community token (see Environment)
  npx vk-mcp-server --check         report what your token is and what it can do
  npx vk-mcp-server --help          this message

Environment:
  VK_ACCESS_TOKEN   the token tools act with, usually a community token; the server
                    starts and lists tools without it. Several communities: their
                    tokens separated by commas, tools then take community_id
  VK_SERVICE_KEY    optional app service key; reads the access token is refused
                    (a wall, under a community token) are made with it instead
  VK_TIMEOUT_MS     abort a VK request after this many ms (default 30000)
  VK_PROBE_RETRY_MS ask VK again what a token is, when it did not answer, at most
                    this often in ms (default 30000)
  VK_API_BASE       point at an API mirror or proxy
  VK_LOGIN_PORT     local port used by --login (default 8790)

Docs: https://github.com/bulatko/vk-mcp-server`);
  process.exit(0);
}

// A missing token used to be fatal here. It cannot be: discovery has to work
// without credentials. Registries introspect the server by starting it with an
// empty environment and reading tools/list — refusing to boot made us look like
// a server with no tools at all. Clients hit the same wall from the other side:
// a user who installs the bundle before pasting a token sees the process die
// with a message on a stream no chat window shows. So we start regardless, and
// the first tool call is what explains the missing token, in the chat.
// Several tokens, one per community, may be listed in it (see tokens.js).
const ACCESS_TOKENS = parseTokens(process.env.VK_ACCESS_TOKEN);
const VK_ACCESS_TOKEN = ACCESS_TOKENS[0];
// A community token posts but cannot read a wall; a service key reads but
// cannot post. Neither covers what someone running a community needs, so
// both can be set, and VKClient sends each read the token refuses to the key.
const VK_SERVICE_KEY = process.env.VK_SERVICE_KEY;

// One client per token, all sharing the key; each remembers on its own which
// methods its token was refused, since a user token and a community token are
// refused different ones. Without a token there is still one client: the key's.
const clients = (ACCESS_TOKENS.length ? ACCESS_TOKENS : [VK_ACCESS_TOKEN]).map(
  (token) => new VKClient(token, VK_SERVICE_KEY)
);
const SEVERAL = clients.length > 1;

// ============================================
// WHAT THE TOKENS REACH
// ============================================

/**
 * VK tokens look alike in a config file and reach very different slices of the
 * API, and the model cannot tell from the tool list which slice it holds: under
 * a community token it calls vk_wall_get, is refused, and spends the turn
 * explaining the refusal instead of doing the work. So the server asks VK once
 * which token it holds and lists only the tools that token — with the service
 * key, if one is set — reaches. The idea and its first version came from
 * windbit's fork.
 *
 * Only the list changes: a tool left out still answers when called, since a
 * client may hold an older list. And anything uncertain fails open — no token,
 * a token VK rejects, a VK that does not answer in time: every tool stays listed.
 */
const TOKEN_PROBE_TIMEOUT_MS = 5000;
// A hundred communities make a hundred probes of two or three requests each;
// VK limits requests per second, so they go a few at a time.
const PROBES_AT_ONCE = 8;
/** The reason a probe gives for a token VK rejected; such a token is never picked to act. */
const REJECTED_REASON = 'VK rejected the token as invalid (error 5)';
/**
 * An answer that says what the token is stays. One that does not — VK timed
 * out, was down, or was busy (6, 10) — is asked again on a later use, at most
 * this often per token: a hundred probes against VK's limits will lose some,
 * and a token lost that way would otherwise be off until a restart.
 */
// Not `Number(...) || 30000` as for VK_TIMEOUT_MS: 0 is a valid value here (ask every time).
const PROBE_RETRY_ENV = process.env.VK_PROBE_RETRY_MS?.trim();
const PROBE_RETRY_MS = PROBE_RETRY_ENV && Number(PROBE_RETRY_ENV) >= 0 ? Number(PROBE_RETRY_ENV) : 30000;
const SURE_KINDS = new Set(['community', 'user', 'vkid', 'service', 'none']);
const isSure = (info) => SURE_KINDS.has(info.kind) || info.reason === REJECTED_REASON;

/** Per token: the last answer, when it came, and the probe under way, if any. */
const probes = clients.map(() => ({ info: null, at: 0, pending: null }));
let probing = 0;
const queued = [];

/** Runs a probe once fewer than PROBES_AT_ONCE are under way. */
async function oneOfFew(probe) {
  while (probing >= PROBES_AT_ONCE) await new Promise((resolve) => queued.push(resolve));
  probing += 1;
  try {
    return await probe();
  } finally {
    probing -= 1;
    queued.shift()?.();
  }
}

/** What token i is: remembered when sure, asked again when not and due. Never two probes of one token at once. */
function probeOnce(i) {
  const state = probes[i];
  if (state.pending) return state.pending;
  if (state.info && (isSure(state.info) || Date.now() - state.at < PROBE_RETRY_MS)) return state.info;
  state.pending = oneOfFew(() => probeToken(clients[i])).then((info) => {
    Object.assign(state, { info, at: Date.now(), pending: null });
    return info;
  });
  return state.pending;
}

/** What each token is, in the order of VK_ACCESS_TOKEN, asked of VK on first use. */
function detectTokens() {
  return Promise.all(probes.map((_, i) => probeOnce(i)));
}

/**
 * What VK_ACCESS_TOKEN is, asked of VK on first use. With several tokens,
 * kind is "several" and tokens holds what each one is.
 */
function detectToken() {
  return detectTokens().then((found) => (SEVERAL ? { kind: 'several', tokens: found } : found[0]));
}

async function probeToken(client) {
  const token = client.accessToken;
  if (!token) return { kind: VK_SERVICE_KEY ? 'service' : 'none' };
  // Straight to VK with the token itself: VKClient.call would hand a refusal
  // to the service key, and the refusal is the answer here.
  const ask = (method, params = {}) => client.request(method, params, token);

  try {
    // Only a community token may call this, and it answers with the rights the
    // token was issued with; groups.getById without arguments names the community.
    const { permissions } = await ask('groups.getTokenPermissions');
    const found = await ask('groups.getById').then((r) => (r.groups ?? r)[0], () => null);
    return {
      kind: 'community',
      ...(found && { community: { id: found.id, name: found.name, screen_name: found.screen_name } }),
      scopes: (permissions ?? []).map((p) => p.name),
    };
  } catch (error) {
    if (error.vkCode === 28) return { kind: 'service' };
    if (error.vkCode === 5) return { kind: 'unknown', reason: REJECTED_REASON };
    if (!error.vkCode) return { kind: 'unknown', reason: `VK could not be asked: ${error.message}` };
  }

  if (token.startsWith('vk2.')) return { kind: 'vkid' };
  // users.get without arguments names the owner of a user token.
  const me = await ask('users.get').catch(() => null);
  if (Array.isArray(me) && me.length) return { kind: 'user' };
  return { kind: 'unknown', reason: 'VK did not say what kind of token this is' };
}

/**
 * Measured on the live API rather than read from VK's schema, which is wrong in
 * both directions — it has wall.post as user-only, and a community token posts.
 * The community token was checked with every right ticked (2026-10-01, again
 * 2026-10-10), the service key on 2026-10-10; a VK ID token reads what a key
 * reads (2026-07-26). Both read members only where the community shows them.
 * Tools in neither set are left to user tokens, which VK no longer issues to
 * new apps.
 */
const REACHED_BY_COMMUNITY = new Set([
  'vk_users_get',
  'vk_groups_get_by_id',
  'vk_groups_get_members',
  'vk_wall_post',
  'vk_wall_create_comment',
  'vk_stories_post_photo',
  'vk_stories_post_video',
  'vk_messages_get_conversations',
  'vk_messages_get_history',
  'vk_messages_send',
  'vk_messages_mark_as_read',
  'vk_events_listen',
  'vk_events_get',
]);
const REACHED_BY_KEY = new Set(['vk_users_get', 'vk_wall_get', 'vk_groups_get_by_id', 'vk_groups_get_members']);
// The community's inbox and events: under a user token the inbox would be the
// person's own, and listening as a community is checked only with its token.
const COMMUNITY_ONLY = new Set([
  'vk_messages_get_conversations',
  'vk_messages_get_history',
  'vk_messages_send',
  'vk_messages_mark_as_read',
  'vk_events_listen',
  'vk_events_get',
]);

const NEEDS_COMMUNITY_TOKEN =
  'Needs a community token: open a community you manage → Manage → API usage → Access tokens → Create token.';
const NEEDS_USER_TOKEN = 'VK keeps this for user tokens, which it no longer issues to new apps.';

/** Why the configured tokens cannot use a tool, or null when they can. */
function whyUnreachable(name, info) {
  if (name === 'vk_token_info') return null;
  if (info.kind === 'several') {
    // A tool is there when any of the tokens reaches it; the server picks that one.
    // A token VK rejected reaches nothing, and must not hold the list open the
    // way an unanswered probe does — unless every token is rejected.
    const live = info.tokens.filter((one) => one.reason !== REJECTED_REASON);
    const reasons = (live.length ? live : info.tokens).map((one) => whyUnreachable(name, one));
    return reasons.includes(null) ? null : [...new Set(reasons)].join(' ');
  }
  const keyReads = Boolean(VK_SERVICE_KEY) || info.kind === 'service' || info.kind === 'vkid';
  if (keyReads && REACHED_BY_KEY.has(name)) return null;

  switch (info.kind) {
    case 'community':
      if (REACHED_BY_COMMUNITY.has(name)) return null;
      return REACHED_BY_KEY.has(name)
        ? 'VK refuses this read to a community token (error 27). Set VK_SERVICE_KEY as well and the server makes it with the key.'
        : `VK refuses this to a community token (error 27). ${NEEDS_USER_TOKEN}`;
    case 'service':
    case 'vkid':
      return REACHED_BY_COMMUNITY.has(name) ? NEEDS_COMMUNITY_TOKEN : NEEDS_USER_TOKEN;
    case 'user':
      return COMMUNITY_ONLY.has(name) ? `It acts as a community. ${NEEDS_COMMUNITY_TOKEN}` : null;
    case 'none':
      return 'No VK token is configured.';
    default:
      return null;
  }
}

/** The token probe, or null when VK has not answered within the timeout. */
async function settledTokenInfo() {
  // Cleared once VK answers: a pending timer would keep the process alive
  // after the client hangs up.
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, TOKEN_PROBE_TIMEOUT_MS, null);
  });
  const info = await Promise.race([detectToken(), timeout]);
  clearTimeout(timer);
  return info;
}

/** Whether to offer a tool: when the tokens reach it, or when unsure. */
function offered(name, info) {
  // No token is how registries introspect, and they must see every tool. An
  // unknown kind needs no case here: whyUnreachable keeps every tool for it.
  return !info || info.kind === 'none' || !whyUnreachable(name, info);
}

/** The tool list to show. */
async function listedTools() {
  const info = await settledTokenInfo();
  return tools.filter((tool) => offered(tool.name, info));
}

/** The community a community token acts as, from the token probe or, failing that, from VK. */
async function ownCommunityId(client) {
  const info = await detectToken();
  if (info.community) return info.community.id;
  const found = await client.call('groups.getById').then((r) => (r.groups ?? r)[0], () => null);
  if (!found) throw new Error(`Listening to a community needs a community token. ${NEEDS_COMMUNITY_TOKEN}`);
  return found.id;
}

/**
 * Events per community, once vk_events_listen has started them, by community
 * id. One set per process: stdio serves one client.
 */
const communityEvents = new Map();

// ============================================
// WHICH TOKEN ACTS
// ============================================

/**
 * Tools that act as a community, and so must know which one when
 * VK_ACCESS_TOKEN holds several: they take community_id. Writing has to be
 * told — the server does not guess whose name to post in.
 */
const ACTS_AS_COMMUNITY = new Set([
  'vk_wall_post',
  'vk_wall_create_comment',
  'vk_stories_post_photo',
  'vk_stories_post_video',
  'vk_messages_get_conversations',
  'vk_messages_get_history',
  'vk_messages_send',
  'vk_messages_mark_as_read',
  'vk_events_listen',
  'vk_events_get',
]);

const COMMUNITY_ID_DESCRIPTION =
  'Which of your communities acts, when VK_ACCESS_TOKEN holds tokens of several (ID or short name, e.g. 123 or apiclub; see vk_token_info). Leave out with a single token.';

const LISTED_AT_MOST = 20;

/** The communities the tokens act as, each with the client of its token, in configured order. */
async function configuredCommunities() {
  const found = await detectTokens();
  const seen = new Set();
  const communities = [];
  found.forEach((info, i) => {
    if (!info.community || seen.has(info.community.id)) return;
    seen.add(info.community.id);
    communities.push({ ...info.community, client: clients[i] });
  });
  return communities;
}

/** The community a community_id, owner_id or group_id names: id (with or without a minus) or short name. */
function findCommunity(communities, ref) {
  if (ref === undefined || ref === null || ref === '') return null;
  const text = String(ref).trim().toLowerCase();
  const id = /^-?\d+$/.test(text) ? Math.abs(Number(text)) : null;
  return communities.find((c) => (id !== null ? c.id === id : c.screen_name?.toLowerCase() === text)) ?? null;
}

/** One line per community, cut at LISTED_AT_MOST. */
function listCommunities(communities) {
  const lines = communities
    .slice(0, LISTED_AT_MOST)
    .map((c) => `${c.id} — ${c.name}${c.screen_name ? ` (${c.screen_name})` : ''}`);
  if (communities.length > LISTED_AT_MOST) {
    lines.push(`…and ${communities.length - LISTED_AT_MOST} more — vk_token_info lists all`);
  }
  return lines.join('\n');
}

/**
 * The first token that is not a community's: the one that reads, and that a
 * write not tied to a community goes out with. A token VK rejected as invalid
 * is skipped — it would fail every call it was handed.
 */
async function firstNonCommunityClient() {
  const found = await detectTokens();
  const i = found.findIndex((info) => info.kind !== 'community' && info.reason !== REJECTED_REASON);
  return i === -1 ? null : clients[i];
}

/**
 * Which client a tool call goes out with, and the community it acts as when
 * that is known. With one token, that token — as it always was.
 */
async function route(name, args) {
  if (!ACTS_AS_COMMUNITY.has(name)) {
    if (!SEVERAL) return { client: clients[0] };
    return { client: (await firstNonCommunityClient()) ?? clients[0] };
  }

  const asked = args.community_id;
  if (!SEVERAL && (asked === undefined || asked === null || asked === '')) return { client: clients[0], single: true };

  const communities = await configuredCommunities();
  if (asked !== undefined && asked !== null && asked !== '') {
    const community = findCommunity(communities, asked);
    if (community) return { client: community.client, community };
    throw new Error(
      communities.length
        ? `None of the configured tokens acts as community ${asked}. Configured communities:\n${listCommunities(communities)}`
        : `None of the configured tokens acts as community ${asked}: VK_ACCESS_TOKEN holds no community token. ${NEEDS_COMMUNITY_TOKEN}`
    );
  }

  const owner = Number(args.owner_id);
  const named =
    (Number.isFinite(owner) && owner < 0 && findCommunity(communities, -owner)) || findCommunity(communities, args.group_id);
  if (named) return { client: named.client, community: named };

  // Only a token VK confirmed as a person's writes as one: an unknown token may
  // be a community's whose probe failed, and would write in its name unasked.
  const found = await detectTokens();
  const users = COMMUNITY_ONLY.has(name) ? [] : clients.filter((_, i) => found[i].kind === 'user');

  // A target that is none of the communities (someone's wall, another
  // community) is written to as the user.
  const target = args.owner_id !== undefined || (args.group_id !== undefined && args.group_id !== '');
  if (target && users.length) return { client: users[0] };

  // Nothing named: fine only when there is one way to act at all.
  if (communities.length + users.length === 1) {
    return communities.length ? { client: communities[0].client, community: communities[0] } : { client: users[0] };
  }

  if (!communities.length && !users.length) {
    if (COMMUNITY_ONLY.has(name)) throw new Error(`It acts as a community. ${NEEDS_COMMUNITY_TOKEN}`);
    throw new Error(
      'None of the configured tokens is known to act as a community or a person: VK did not say what they are (see vk_token_info). Nothing was sent.'
    );
  }
  const parts = [];
  if (communities.length) {
    parts.push(
      `${communities.length > 1 ? 'Several communities are configured' : `One community is configured, next to ${users.length > 1 ? 'user tokens' : 'a user token'}`}; ` +
        `to act as a community, say which with community_id:\n${listCommunities(communities)}`
    );
  }
  if (users.length) {
    parts.push(
      communities.length
        ? 'To write as the user instead, give owner_id of the wall to write on.'
        : 'Several user tokens are configured; give owner_id of the wall to write on.'
    );
  }
  throw new Error(`${parts.join('\n')}\nNothing was sent.`);
}

// ============================================
// APP UI (MCP Apps)
// ============================================

/**
 * A wall is a stream of photos, view counts and reactions, and handing it to
 * the model as JSON throws all of that away — the user reads a transcription of
 * a feed instead of seeing one. MCP Apps let a tool name an HTML resource the
 * host renders in the conversation, so `vk_wall_get` returns both: structured
 * data for the model, and a card for the person.
 *
 * The extension is versioned separately from the core protocol (2026-01-26) and
 * hosts that do not implement it simply ignore the metadata, so this costs
 * nothing where it is unsupported.
 */
const UI_MIME_TYPE = 'text/html;profile=mcp-app';
const CARD_UI_URI = 'ui://vk/card.html';

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui');

/**
 * VK serves photos from a spread of hosts that changes without notice, so the
 * policy names the families rather than individual origins. Nothing is allowed
 * to phone home: the card renders what the tool already returned.
 */
const CARD_UI_CSP = {
  resourceDomains: ['https://*.userapi.com', 'https://*.vk.com', 'https://*.vk.me'],
};

const UI_RESOURCES = [
  {
    uri: CARD_UI_URI,
    name: 'VK card',
    description:
      'Renders what a tool returned: wall posts with their photos and counters, communities with their banner and size, or profiles.',
    mimeType: UI_MIME_TYPE,
    file: 'card.html',
    _meta: { ui: { csp: CARD_UI_CSP } },
  },
];

/**
 * Both spellings go on the wire: hosts on the current extension read
 * `_meta.ui.resourceUri`, earlier ones read the flat `ui/resourceUri` key, and
 * the official helper emits both for exactly this reason.
 */
const uiToolMeta = (uri) => ({ ui: { resourceUri: uri }, 'ui/resourceUri': uri });
// ============================================
// TOOL DEFINITIONS
// ============================================

const tools = [
  {
    name: 'vk_users_get',
    title: 'Get user profiles',
    _meta: uiToolMeta(CARD_UI_URI),
    description: 'Look up VK users by numeric ID or short name (e.g. durov). Use this to resolve a name to an ID before calling other tools, or to check whether a profile is closed.',
    inputSchema: {
      type: 'object',
      properties: {
        user_ids: { type: 'string', description: 'Comma-separated user IDs or screen names' },
        fields: { type: 'string', description: 'Profile fields to return' },
      },
    },
  },
  {
    name: 'vk_users_search',
    title: 'Search users',
    description: 'Find VK users by name, optionally narrowed by city, country, sex or age. Returns matches with a total count; page through them with offset.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search query (name or keywords)' },
        count: { type: 'number', description: 'Number of results (max 1000)' },
        offset: { type: 'number', description: 'Offset for pagination' },
        fields: { type: 'string', description: 'Additional profile fields to return' },
        city: { type: 'number', description: 'City ID to filter by' },
        country: { type: 'number', description: 'Country ID to filter by' },
        sex: { type: 'number', description: 'Sex filter: 1 — female, 2 — male', enum: [1, 2] },
        age_from: { type: 'number', description: 'Minimum age' },
        age_to: { type: 'number', description: 'Maximum age' },
      },
      required: ['q'],
    },
  },
  {
    name: 'vk_wall_get',
    title: 'Read a wall',
    description: 'Read posts from a user or community wall, newest first. Pass domain for a short address (durov) or owner_id for a numeric one — negative for a community, positive for a person. Each post carries its likes, reposts, comments and views.',
    _meta: uiToolMeta(CARD_UI_URI),
    inputSchema: {
      type: 'object',
      properties: {
        owner_id: { type: 'number', description: 'Wall owner ID (negative for community)' },
        domain: { type: 'string', description: 'Short address of user or community' },
        count: { type: 'number', description: 'Number of posts (1-100)' },
        offset: { type: 'number', description: 'Offset for pagination' },
        filter: { type: 'string', description: 'Filter: all, owner, others, postponed, suggests', enum: ['all', 'owner', 'others', 'postponed', 'suggests'] },
      },
    },
  },
  {
    name: 'vk_wall_post',
    title: 'Publish a post',
    description: 'Publish a post on a wall. Under a community token, leave owner_id out and the post goes on that community\'s wall. Otherwise, to post in a community, set owner_id to the community ID with a minus sign (-123) and from_group true, or it appears as your personal post on the community wall. Attach media with the attachment string that vk_photos_upload_wall returns. Returns the new post_id.',
    inputSchema: {
      type: 'object',
      properties: {
        owner_id: { type: 'number', description: 'Wall owner: a community as a negative number (-123), a person as a positive one. Defaults to the token\'s own community under a community token, to the token owner otherwise.' },
        message: { type: 'string', description: 'Post text content' },
        from_group: { type: 'boolean', description: 'Post on behalf of community' },
        attachments: { type: 'string', description: 'Comma-separated attachments (e.g. photo123_456,link)' },
        publish_date: { type: 'number', description: 'Unix timestamp for scheduled post (must be within 2 weeks)' },
        guid: { type: 'string', description: 'Unique identifier to prevent duplicate posts' },
      },
      required: ['message'],
    },
  },
  {
    name: 'vk_wall_create_comment',
    title: 'Comment on a post',
    description: 'Add a comment to a post. owner_id is negative for a community. Returns the new comment_id.',
    inputSchema: {
      type: 'object',
      properties: {
        owner_id: { type: 'number', description: 'Wall owner: a community as a negative number (-123), a person as a positive one. Defaults to the token owner.' },
        post_id: { type: 'number', description: 'Post ID' },
        message: { type: 'string', description: 'Comment text' },
      },
      required: ['owner_id', 'post_id', 'message'],
    },
  },
  {
    name: 'vk_wall_get_by_id',
    title: 'Get specific posts',
    description: 'Fetch particular posts by their full IDs in {owner_id}_{post_id} form, e.g. -1_340393. Use it to re-read a post you already know about, such as one you just published.',
    inputSchema: {
      type: 'object',
      properties: {
        posts: { type: 'string', description: 'Comma-separated post IDs in format {owner_id}_{post_id} (e.g. -123_456)' },
        fields: { type: 'string', description: 'Additional profile fields to return' },
      },
      required: ['posts'],
    },
  },
  {
    name: 'vk_wall_edit',
    title: 'Edit a post',
    description: 'Replace the text or attachments of an existing post. owner_id is negative for a community. Editing overwrites the previous content, so pass the full new text rather than an addition.',
    inputSchema: {
      type: 'object',
      properties: {
        owner_id: { type: 'number', description: 'Wall owner: a community as a negative number (-123), a person as a positive one. Defaults to the token owner.' },
        post_id: { type: 'number', description: 'Post ID to edit' },
        message: { type: 'string', description: 'New post text' },
        attachments: { type: 'string', description: 'Comma-separated attachments' },
      },
      required: ['post_id'],
    },
  },
  {
    name: 'vk_wall_delete',
    title: 'Delete a post',
    description: 'Delete a post from a wall. owner_id is negative for a community. This cannot be undone.',
    inputSchema: {
      type: 'object',
      properties: {
        owner_id: { type: 'number', description: 'Wall owner: a community as a negative number (-123), a person as a positive one. Defaults to the token owner.' },
        post_id: { type: 'number', description: 'Post ID to delete' },
      },
      required: ['post_id'],
    },
  },
  {
    name: 'vk_photos_upload_wall',
    title: 'Upload a photo for a post',
    description: 'Upload a photo so it can be attached to a post. Takes a URL or a local file path, runs VK\'s three-step upload, and returns an attachment string like photo-1_2 to pass to vk_wall_post or vk_wall_edit. group_id is positive here, without the minus sign. Needs a full user token: VK refuses a community token here (error 27), and has no other way for one to attach a photo to a post.',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: 'Community ID or its short name (e.g. apiclub). Positive and without the minus sign — the minus belongs to owner_id on a wall, not here.' },
        image: { type: 'string', description: 'Image URL (http/https) or absolute local file path' },
        caption: { type: 'string', description: 'Photo caption' },
      },
      required: ['image'],
    },
  },
  {
    name: 'vk_stories_post_photo',
    title: 'Publish a photo story',
    description: 'Publish a photo story on VK (three-step upload: get upload server, upload the photo, save). Posts a personal story, or a community one when group_id is set.',
    inputSchema: {
      type: 'object',
      properties: {
        image: { type: 'string', description: 'Image URL (http/https) or absolute local file path' },
        group_id: { type: 'string', description: 'Community ID or its short name (e.g. apiclub) to post as. Positive and without the minus sign. Omit to post a personal story.' },
        add_to_news: { type: 'boolean', description: 'Add the story to the news feed (default true)' },
        link_text: { type: 'string', description: 'Link button text', enum: ['to_store', 'vote', 'more', 'book', 'order', 'enroll', 'fill', 'signup', 'buy', 'ticket', 'write', 'open', 'learn_more', 'view', 'go_to', 'contact', 'watch', 'play', 'install', 'read', 'calendar'] },
        link_url: { type: 'string', description: 'Link URL for the button (requires link_text)' },
      },
      required: ['image'],
    },
  },
  {
    name: 'vk_stories_post_video',
    title: 'Publish a video story',
    description: 'Publish a video story on VK (three-step upload: get upload server, upload the video, save). Posts a personal story, or a community one when group_id is set.',
    inputSchema: {
      type: 'object',
      properties: {
        video: { type: 'string', description: 'Video URL (http/https) or absolute local file path' },
        group_id: { type: 'string', description: 'Community ID or its short name (e.g. apiclub) to post as. Positive and without the minus sign. Omit to post a personal story.' },
        add_to_news: { type: 'boolean', description: 'Add the story to the news feed (default true)' },
        link_text: { type: 'string', description: 'Link button text', enum: ['to_store', 'vote', 'more', 'book', 'order', 'enroll', 'fill', 'signup', 'buy', 'ticket', 'write', 'open', 'learn_more', 'view', 'go_to', 'contact', 'watch', 'play', 'install', 'read', 'calendar'] },
        link_url: { type: 'string', description: 'Link URL for the button (requires link_text)' },
      },
      required: ['video'],
    },
  },
  // Community messages. A community token reaches all of these (checked live);
  // they are the inbox of whoever runs the community, which is why the token
  // has to be one: a service key or a VK ID token is refused.
  {
    name: 'vk_messages_get_conversations',
    title: 'List community conversations',
    description: 'List the conversations in your community\'s inbox, newest first, with the last message of each and the names of the people in them. Use filter "unread" to see what is waiting for a reply. Needs a community token with the messages right.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          type: 'string',
          enum: ['all', 'unread', 'important', 'unanswered'],
          description: 'Which conversations: all (default), unread, important, or unanswered',
        },
        count: { type: 'number', description: 'How many to return (default 20, max 200)' },
        offset: { type: 'number', description: 'Offset for pagination' },
      },
    },
  },
  {
    name: 'vk_messages_get_history',
    title: 'Read a conversation',
    description: 'Read the messages of one conversation in your community\'s inbox, newest first. peer_id is the person\'s user ID, as vk_messages_get_conversations shows it. Needs a community token with the messages right.',
    inputSchema: {
      type: 'object',
      properties: {
        peer_id: { type: 'number', description: 'User ID of the person the community is talking to' },
        count: { type: 'number', description: 'How many messages to return (default 20, max 200)' },
        offset: { type: 'number', description: 'Offset for pagination' },
      },
      required: ['peer_id'],
    },
  },
  {
    name: 'vk_messages_send',
    title: 'Reply as the community',
    description: 'Send a message from your community to a person. VK only delivers to people who have written to the community or allowed it to message them. This reaches a real person: show the user the text before sending. Returns the new message_id.',
    inputSchema: {
      type: 'object',
      properties: {
        peer_id: { type: 'number', description: 'User ID of the recipient' },
        message: { type: 'string', description: 'Message text' },
        attachment: { type: 'string', description: 'Optional media, e.g. photo-1_2 or doc-1_2, comma-separated' },
        reply_to: { type: 'number', description: 'Optional ID of the message this answers, to quote it' },
      },
      required: ['peer_id', 'message'],
    },
  },
  {
    name: 'vk_messages_mark_as_read',
    title: 'Mark a conversation as read',
    description: 'Mark every message in one conversation of your community\'s inbox as read, e.g. after answering it.',
    inputSchema: {
      type: 'object',
      properties: {
        peer_id: { type: 'number', description: 'User ID of the person the community is talking to' },
      },
      required: ['peer_id'],
    },
  },
  // Community events. VK refuses a community token comments, likes and the
  // wall, but pushes them as events to a community that listens (checked live).
  {
    name: 'vk_events_listen',
    title: 'Start watching the community',
    description: 'Start receiving what happens in your community as it happens: new comments with their text and ID (so you can answer them with vk_wall_create_comment), likes, new posts and reposts, people joining and leaving, messages. Turns on the community\'s Long Poll and the event types if they are off. VK keeps no history: only events from now on are seen, while this server runs. Read them with vk_events_get.',
    inputSchema: {
      type: 'object',
      properties: {
        types: {
          type: 'array',
          items: { type: 'string' },
          description: `Event types to turn on. Default: ${DEFAULT_EVENT_TYPES.join(', ')}`,
        },
      },
    },
  },
  {
    name: 'vk_events_get',
    title: 'Read community events',
    description: `Read the community events received since vk_events_listen, oldest first. Pass the returned cursor as after next time to get only new ones. With wait (up to ${WAIT_SECONDS} seconds) it holds until something arrives — call it in a loop to follow the community, e.g. to answer each new comment.`,
    inputSchema: {
      type: 'object',
      properties: {
        after: { type: 'number', description: 'Cursor from the previous call; events after it are returned (default: all received)' },
        types: { type: 'array', items: { type: 'string' }, description: 'Only these event types, e.g. ["wall_reply_new"]' },
        wait: { type: 'number', description: `Seconds to wait for an event when there is none yet (0–${WAIT_SECONDS}, default 0)` },
        limit: { type: 'number', description: 'Most events to return (default 50, max 200)' },
      },
    },
  },
  {
    name: 'vk_groups_search',
    title: 'Search communities',
    description: 'Find communities by keyword, optionally narrowed by type, country, city or sort order. Returns matches with a total count.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search query' },
        count: { type: 'number', description: 'Number of results (max 1000)' },
        offset: { type: 'number', description: 'Offset for pagination' },
        fields: { type: 'string', description: 'Additional community fields to return' },
        type: { type: 'string', description: 'Community type: group, page or event', enum: ['group', 'page', 'event'] },
        country_id: { type: 'number', description: 'Country ID to filter by' },
        city_id: { type: 'number', description: 'City ID to filter by' },
        future: { type: 'number', description: 'Filter future events: 1 — only future events', enum: [0, 1] },
        sort: { type: 'number', description: 'Sort order: 0 — default, 1 — by speed, 6 — by likes', enum: [0, 1, 6] },
      },
      required: ['q'],
    },
  },
  {
    name: 'vk_groups_get_members',
    title: 'List community members',
    description: 'List the members of a community. Returns bare user IDs unless you ask for fields, in which case it returns profiles. Many communities hide their member list, which comes back as an access error rather than an empty list.',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: 'Community ID or its short name (e.g. apiclub). Positive and without the minus sign — the minus belongs to owner_id on a wall, not here.' },
        count: { type: 'number', description: 'Number of members to return (max 1000)' },
        offset: { type: 'number', description: 'Offset for pagination' },
        fields: { type: 'string', description: 'Additional profile fields to return (e.g. photo_200,online,sex,city)' },
        filter: { type: 'string', description: 'Filter: managers, editors, mods, advertisers, friends, unsure', enum: ['managers', 'editors', 'mods', 'advertisers', 'friends', 'unsure'] },
        sort: { type: 'string', description: 'Sort order: id_asc, id_desc, time_asc, time_desc', enum: ['id_asc', 'id_desc', 'time_asc', 'time_desc'] },
      },
      required: ['group_id'],
    },
  },
  {
    name: 'vk_groups_join',
    title: 'Join a community',
    description: 'Join a community as the token owner, or send a join request if it is closed. group_id is positive here, without the minus sign.',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: 'Community ID or its short name (e.g. apiclub). Positive and without the minus sign — the minus belongs to owner_id on a wall, not here.' },
        not_sure: { type: 'number', description: 'For events only: 1 — "maybe attending", 0 — confirmed', enum: [0, 1] },
      },
      required: ['group_id'],
    },
  },
  {
    name: 'vk_groups_get',
    title: 'List your communities',
    description: 'List the communities the token owner belongs to. Needs a user token — a community or service token cannot answer this.',
    inputSchema: {
      type: 'object',
      properties: {
        user_id: { type: 'number', description: 'User ID. Defaults to the token owner.' },
        filter: { type: 'string', description: 'Filter by type' },
        fields: { type: 'string', description: 'Community fields' },
        count: { type: 'number', description: 'Number of communities' },
      },
    },
  },
  {
    name: 'vk_groups_get_by_id',
    title: 'Get community info',
    _meta: uiToolMeta(CARD_UI_URI),
    description: 'Look up communities by numeric ID or short name (e.g. apiclub). Use it to resolve a name to an ID, or to read the description, member count and type before deciding what to do with it.',
    inputSchema: {
      type: 'object',
      properties: {
        group_ids: { type: 'string', description: 'Comma-separated community IDs or short names (e.g. apiclub,vk). Positive and without the minus sign.' },
        fields: { type: 'string', description: 'Community fields' },
      },
    },
  },
  {
    name: 'vk_friends_get',
    title: 'List friends',
    description: 'List a user\'s friends. Returns bare IDs unless you ask for fields. Needs a user token, and only works for profiles that expose their friend list.',
    inputSchema: {
      type: 'object',
      properties: {
        user_id: { type: 'number', description: 'User ID. Defaults to the token owner.' },
        order: { type: 'string', enum: ['hints', 'random', 'name'] },
        fields: { type: 'string', description: 'Profile fields' },
        count: { type: 'number', description: 'Number of friends' },
      },
    },
  },
  {
    name: 'vk_newsfeed_get',
    title: 'Read your newsfeed',
    description: 'Read the token owner\'s own newsfeed. Needs a user token — this is the feed of the account the token belongs to, not a public one.',
    inputSchema: {
      type: 'object',
      properties: {
        filters: { type: 'string', description: 'Filter by type: post, photo, video' },
        count: { type: 'number', description: 'Number of items' },
        start_from: { type: 'string', description: 'Pagination cursor' },
      },
    },
  },
  {
    name: 'vk_stats_get',
    title: 'Community statistics',
    description: 'Read a community\'s statistics by period: reach, visitors and activity. The token owner must be an administrator of that community, otherwise VK denies access.',
    inputSchema: {
      type: 'object',
      properties: {
        group_id: { type: 'string', description: 'Community ID or its short name (e.g. apiclub). Positive and without the minus sign — the minus belongs to owner_id on a wall, not here.' },
        interval: { type: 'string', enum: ['day', 'week', 'month', 'year', 'all'] },
        intervals_count: { type: 'number', description: 'Number of intervals' },
      },
      required: ['group_id'],
    },
  },
  {
    name: 'vk_likes_get',
    title: 'See who reacted',
    description: 'List the users who liked or reacted to an object — a post, comment, photo or video — with counts per reaction. owner_id is negative for a community; item_id is the post or object ID.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          description: 'Object type',
          enum: ['post', 'comment', 'photo', 'audio', 'video', 'note', 'photo_comment', 'video_comment', 'topic_comment', 'sitepage'],
        },
        owner_id: { type: 'number', description: 'Owner ID of the object (negative for community)' },
        item_id: { type: 'number', description: 'Object ID' },
        reaction_id: {
          type: 'number',
          description: 'Filter by reaction: 0 — like ❤️, 1 — laugh 😂, 2 — wow 😮, 3 — admiration 🔥, 4 — angry 😡, 5 — sad 😢',
          enum: [0, 1, 2, 3, 4, 5],
        },
        count: { type: 'number', description: 'Number of users to return (max 1000)' },
        offset: { type: 'number', description: 'Offset for pagination' },
      },
      required: ['type', 'item_id'],
    },
  },
  {
    name: 'vk_photos_get',
    title: 'Get photos',
    description: 'List photos from an album. album_id accepts wall, profile or saved as well as a numeric album ID. owner_id is negative for a community.',
    inputSchema: {
      type: 'object',
      properties: {
        owner_id: { type: 'number', description: 'Album owner: negative for a community, positive for a person.' },
        album_id: { type: 'string', description: 'Album ID or: wall, profile, saved' },
        count: { type: 'number', description: 'Number of photos' },
      },
    },
  },
  {
    name: 'vk_token_info',
    title: 'What the VK token can do',
    description: 'Say which VK token the server holds — a community token, a user token, a VK ID sign-in token or an app service key — which community it acts as and with which rights, which tools work with it, and for each tool that does not, what would make it work. Call it when unsure what you can do in VK, or before telling the user something cannot be done.',
    inputSchema: { type: 'object', properties: {} },
  },
];

// Output schemas. A tool that declares one must return structuredContent that
// validates against it, so these stay deliberately loose: VK adds fields over
// time and a strict schema would reject perfectly good responses. They describe
// the shape the model can rely on, not every field VK might send.
const listOutput = (itemsDescription) => ({
  type: 'object',
  properties: {
    count: {
      type: 'number',
      description: 'Total number of matches on VK, which is usually larger than the returned page',
    },
    items: { type: 'array', description: itemsDescription, items: { type: 'object' } },
    pagination: {
      type: 'object',
      description:
        'Where this page sits in the whole result. Call the tool again with offset set to next_offset to continue; when next_offset is null there is nothing left to fetch.',
      properties: {
        total: { type: 'number', description: 'How many matches VK has in total' },
        returned: { type: 'number', description: 'How many came back on this page' },
        offset: { type: 'number', description: 'The offset this page started at' },
        next_offset: {
          type: ['number', 'null'],
          description: 'Offset for the next page, or null when this page is the last one',
        },
        next_from: {
          type: 'string',
          description: 'Cursor for the next page, on the tools that page by cursor rather than offset',
        },
      },
    },
  },
  required: ['items'],
});

const successOutput = {
  type: 'object',
  properties: { success: { type: 'boolean', description: 'Whether VK accepted the change' } },
  required: ['success'],
};

const OUTPUT_SCHEMAS = {
  vk_users_get: listOutput('User profiles'),
  vk_users_search: listOutput('Matching user profiles'),
  vk_wall_get: listOutput('Wall posts, newest first'),
  vk_wall_get_by_id: listOutput('The requested posts'),
  vk_groups_get: listOutput('Communities the user belongs to'),
  vk_groups_search: listOutput('Matching communities'),
  vk_groups_get_members: listOutput('Member IDs, or profiles when fields are requested'),
  vk_friends_get: listOutput('Friend IDs, or profiles when fields are requested'),
  vk_newsfeed_get: listOutput('Newsfeed entries'),
  vk_likes_get: listOutput('Users who reacted to the object'),
  vk_photos_get: listOutput('Photos in the album'),
  vk_stats_get: listOutput('One entry per statistics period'),
  vk_groups_get_by_id: {
    type: 'object',
    properties: { groups: { type: 'array', description: 'Community profiles', items: { type: 'object' } } },
  },
  vk_wall_post: {
    type: 'object',
    properties: { post_id: { type: 'number', description: 'ID of the published post' } },
    required: ['post_id'],
  },
  vk_wall_create_comment: {
    type: 'object',
    properties: { comment_id: { type: 'number', description: 'ID of the created comment' } },
    required: ['comment_id'],
  },
  vk_photos_upload_wall: {
    type: 'object',
    properties: {
      attachment: {
        type: 'string',
        description: 'Attachment string such as photo-1_2, ready to pass to vk_wall_post',
      },
      id: { type: 'number', description: 'Photo ID' },
      owner_id: { type: 'number', description: 'Owner of the uploaded photo' },
    },
    required: ['attachment'],
  },
  vk_wall_edit: successOutput,
  vk_wall_delete: successOutput,
  vk_groups_join: successOutput,
  vk_stories_post_photo: listOutput('The created photo story'),
  vk_stories_post_video: listOutput('The created video story'),
  vk_messages_get_conversations: listOutput('Conversations, each with its last message; names are in profiles'),
  vk_messages_get_history: listOutput('Messages, newest first; names are in profiles'),
  vk_messages_send: {
    type: 'object',
    properties: { message_id: { type: 'number', description: 'ID of the sent message' } },
    required: ['message_id'],
  },
  vk_messages_mark_as_read: successOutput,
  vk_events_listen: {
    type: 'object',
    properties: {
      listening: { type: 'boolean', description: 'Whether events are being received' },
      community_id: { type: 'number', description: 'The community being watched' },
      since: { type: 'string', description: 'When listening began; nothing earlier is seen' },
      long_poll_turned_on: { type: 'boolean', description: 'Whether the community\'s Long Poll was off and this call turned it on' },
      events_on: { type: 'array', items: { type: 'string' }, description: 'Event types the community now sends' },
      not_available: {
        type: 'array',
        items: { type: 'string' },
        description: 'Requested types VK did not turn on for this community (unknown, or tied to a feature it lacks)',
      },
    },
    required: ['listening'],
  },
  vk_events_get: {
    type: 'object',
    properties: {
      community_id: { type: 'number', description: 'The community these events are from' },
      listening: { type: 'boolean', description: 'Whether events are still being received' },
      stopped_because: { type: 'string', description: 'Why listening ended, when it has' },
      since: { type: 'string', description: 'When listening began' },
      events: {
        type: 'array',
        description: 'Events, oldest first; object is what VK sent for that type',
        items: {
          type: 'object',
          properties: {
            seq: { type: 'number' },
            type: { type: 'string' },
            at: { type: 'string', description: 'When the server received it' },
            object: { type: 'object' },
          },
        },
      },
      cursor: { type: 'number', description: 'Pass as after to get only newer events' },
      more: { type: 'boolean', description: 'Whether more events wait after this page' },
      missed: { type: 'number', description: 'Events after the cursor that were dropped from the buffer before being read' },
    },
    required: ['listening', 'events', 'cursor'],
  },
  vk_token_info: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        description: 'community, user, vkid (a VK ID sign-in token), service (an app service key), none, or unknown when VK could not say; several when VK_ACCESS_TOKEN holds more than one token',
      },
      community: { type: 'object', description: 'The community a community token acts as: id, name, screen_name' },
      tokens: {
        type: 'array',
        items: { type: 'object' },
        description: 'With several tokens: what each one is, in the order given (kind, community, scopes, reason)',
      },
      communities: {
        type: 'array',
        items: { type: 'object' },
        description: 'With several tokens: the communities they act as (id, name, screen_name) — what community_id takes',
      },
      scopes: { type: 'array', items: { type: 'string' }, description: 'Rights a community token was issued with, as VK names them' },
      service_key: { type: 'boolean', description: 'Whether VK_SERVICE_KEY is set; reads the token is refused are made with it' },
      reason: { type: 'string', description: 'Why the kind is unknown' },
      tools: { type: 'array', items: { type: 'string' }, description: 'Tools that work with the configured tokens' },
      unavailable: {
        type: 'array',
        description: 'Tools that do not, each with what would make it work',
        items: {
          type: 'object',
          properties: { tool: { type: 'string' }, reason: { type: 'string' } },
          required: ['tool', 'reason'],
        },
      },
    },
    required: ['kind', 'tools', 'unavailable'],
  },
};

// Per-area icons (SEP-973). Inline SVG data URIs keep them dependency-free and
// offline; they use currentColor so they follow the client's light or dark theme.
const icon = (paths) => [
  {
    src:
      'data:image/svg+xml;utf8,' +
      encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`
      ),
    mimeType: 'image/svg+xml',
    sizes: ['any'],
  },
];

const ICONS = {
  user: icon('<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-7 8-7s8 3 8 7"/>'),
  wall: icon('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h10M7 13h10M7 17h6"/>'),
  group: icon('<circle cx="9" cy="8" r="3"/><circle cx="17" cy="10" r="2.5"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6M15.5 20c0-2.2 1.5-4 3.5-4s2 1 2 4"/>'),
  photo: icon('<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="m21 16-5-5-4 4-2-2-4 4"/>'),
  chart: icon('<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>'),
  heart: icon('<path d="M12 20s-7-4.5-7-9.5A3.9 3.9 0 0 1 12 8a3.9 3.9 0 0 1 7 2.5C19 15.5 12 20 12 20z"/>'),
  search: icon('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>'),
  story: icon('<circle cx="12" cy="12" r="9" stroke-dasharray="4 3"/><circle cx="12" cy="12" r="3"/>'),
  message: icon('<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12h5"/>'),
  key: icon('<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9M17 6l3 3"/>'),
  bell: icon('<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>'),
};

const TOOL_ICONS = {
  vk_users_get: ICONS.user,
  vk_users_search: ICONS.search,
  vk_friends_get: ICONS.user,
  vk_wall_get: ICONS.wall,
  vk_wall_get_by_id: ICONS.wall,
  vk_wall_post: ICONS.wall,
  vk_wall_edit: ICONS.wall,
  vk_wall_delete: ICONS.wall,
  vk_wall_create_comment: ICONS.wall,
  vk_newsfeed_get: ICONS.wall,
  vk_groups_get: ICONS.group,
  vk_groups_get_by_id: ICONS.group,
  vk_groups_get_members: ICONS.group,
  vk_groups_join: ICONS.group,
  vk_groups_search: ICONS.search,
  vk_photos_get: ICONS.photo,
  vk_photos_upload_wall: ICONS.photo,
  vk_stats_get: ICONS.chart,
  vk_likes_get: ICONS.heart,
  vk_stories_post_photo: ICONS.story,
  vk_stories_post_video: ICONS.story,
  vk_messages_get_conversations: ICONS.message,
  vk_messages_get_history: ICONS.message,
  vk_messages_send: ICONS.message,
  vk_messages_mark_as_read: ICONS.message,
  vk_token_info: ICONS.key,
  vk_events_listen: ICONS.bell,
  vk_events_get: ICONS.bell,
};

// Tools that change something on VK, and whether the change destroys or
// overwrites existing data. Everything not listed here is read-only.
const WRITING_TOOLS = {
  vk_wall_post: { destructive: false },
  vk_wall_edit: { destructive: true },
  vk_wall_delete: { destructive: true },
  vk_wall_create_comment: { destructive: false },
  vk_photos_upload_wall: { destructive: false },
  vk_groups_join: { destructive: false, idempotent: true },
  vk_stories_post_photo: { destructive: false },
  vk_stories_post_video: { destructive: false },
  // Reaches a real person and cannot be unsent: a client that asks before
  // writes should ask here above all.
  vk_messages_send: { destructive: false },
  vk_messages_mark_as_read: { destructive: false, idempotent: true },
  // Changes the community's Long Poll settings, and only turns things on.
  vk_events_listen: { destructive: false, idempotent: true },
};

// MCP annotations let a client tell reads from writes — so it can auto-approve
// a wall lookup while still asking before deleting a post. Derived from one
// table instead of repeated per tool, so a new tool is read-only by default.
for (const tool of tools) {
  if (OUTPUT_SCHEMAS[tool.name]) tool.outputSchema = OUTPUT_SCHEMAS[tool.name];
  if (TOOL_ICONS[tool.name]) tool.icons = TOOL_ICONS[tool.name];
  if (ACTS_AS_COMMUNITY.has(tool.name)) {
    tool.inputSchema.properties.community_id = { type: 'string', description: COMMUNITY_ID_DESCRIPTION };
  }

  const write = WRITING_TOOLS[tool.name];
  tool.annotations = {
    readOnlyHint: !write,
    destructiveHint: write ? write.destructive : false,
    idempotentHint: write ? Boolean(write.idempotent) : true,
    openWorldHint: true, // every tool calls the VK API
  };
}

// ============================================
// TOOL HANDLERS
// ============================================

async function handleToolCall(name, args) {
  try {
    let result;
    // vk_events_get reads a stream already started, and picks it itself.
    const { client: vk, community, single } = name === 'vk_events_get' ? {} : await route(name, args);

    switch (name) {
      case 'vk_users_get':
        result = await vk.usersGet({
          user_ids: args.user_ids,
          fields: args.fields ?? 'photo_200,online,status',
        });
        break;

      case 'vk_users_search':
        result = await vk.usersSearch({
          q: args.q,
          count: args.count ?? 20,
          offset: args.offset,
          fields: args.fields ?? 'photo_200,online,status',
          city: args.city,
          country: args.country,
          sex: args.sex,
          age_from: args.age_from,
          age_to: args.age_to,
        });
        break;

      case 'vk_wall_get':
        result = await vk.wallGet({
          owner_id: args.owner_id,
          domain: args.domain,
          count: args.count ?? 20,
          offset: args.offset,
          filter: args.filter,
        });
        break;

      case 'vk_wall_post': {
        // Without owner_id VK posts to the token's own wall, and a community
        // token has none: it refuses with 214. The community's wall is what was
        // meant, and the probe already knows which community that is.
        // With several tokens, the community is the one the call was routed to.
        let ownerId = args.owner_id;
        if (ownerId === undefined) {
          const acting = single ? (await detectToken()).community : community;
          if (acting) ownerId = -acting.id;
        }
        result = await vk.wallPost({
          owner_id: ownerId,
          message: args.message,
          from_group: args.from_group ? 1 : 0,
          attachments: args.attachments,
          publish_date: args.publish_date,
          guid: args.guid,
        });
        break;
      }

      case 'vk_wall_create_comment':
        result = await vk.wallCreateComment({
          owner_id: args.owner_id,
          post_id: args.post_id,
          message: args.message,
        });
        break;

      case 'vk_wall_get_by_id':
        result = await vk.wallGetById({
          posts: args.posts,
          fields: args.fields,
        });
        break;

      case 'vk_wall_edit':
        result = await vk.wallEdit({
          owner_id: args.owner_id,
          post_id: args.post_id,
          message: args.message,
          attachments: args.attachments,
        });
        break;

      case 'vk_wall_delete':
        result = await vk.wallDelete({
          owner_id: args.owner_id,
          post_id: args.post_id,
        });
        break;

      case 'vk_likes_get':
        result = await vk.likesGetList({
          type: args.type,
          owner_id: args.owner_id,
          item_id: args.item_id,
          reaction_id: args.reaction_id,
          count: args.count ?? 100,
          offset: args.offset,
        });
        break;

      case 'vk_photos_upload_wall': {
        const uploadServer = await vk.photosGetWallUploadServer({
          group_id: args.group_id,
        });
        const uploadResult = await vk.uploadPhoto(uploadServer.upload_url, args.image);
        const saved = await vk.photosSaveWallPhoto({
          group_id: args.group_id,
          server: uploadResult.server,
          photo: uploadResult.photo,
          hash: uploadResult.hash,
          caption: args.caption,
        });
        const photo = saved[0];
        result = {
          ...photo,
          attachment: `photo${photo.owner_id}_${photo.id}`,
        };
        break;
      }

      case 'vk_stories_post_photo': {
        const uploadServer = await vk.storiesGetPhotoUploadServer({
          add_to_news: args.add_to_news === false ? 0 : 1,
          group_id: args.group_id,
          link_text: args.link_text,
          link_url: args.link_url,
        });
        const uploadResult = await vk.uploadStoryFile(uploadServer.upload_url, args.image);
        const photoUploadData = uploadResult.response || uploadResult;
        if (!photoUploadData.upload_result) {
          throw new Error(`Story photo upload failed: ${JSON.stringify(uploadResult)}`);
        }
        result = await vk.storiesSave({ upload_results: photoUploadData.upload_result });
        break;
      }

      case 'vk_stories_post_video': {
        const uploadServer = await vk.storiesGetVideoUploadServer({
          add_to_news: args.add_to_news === false ? 0 : 1,
          group_id: args.group_id,
          link_text: args.link_text,
          link_url: args.link_url,
        });
        const uploadResult = await vk.uploadStoryFile(uploadServer.upload_url, args.video, 'video_file');
        const videoUploadData = uploadResult.response || uploadResult;
        if (!videoUploadData.upload_result) {
          throw new Error(`Story video upload failed: ${JSON.stringify(uploadResult)}`);
        }
        result = await vk.storiesSave({ upload_results: videoUploadData.upload_result });
        break;
      }

      case 'vk_messages_get_conversations':
        result = await vk.messagesGetConversations({
          filter: args.filter,
          count: args.count ?? 20,
          offset: args.offset,
          // profiles and groups ride along, so the model can name who wrote
          extended: 1,
        });
        break;

      case 'vk_messages_get_history':
        result = await vk.messagesGetHistory({
          peer_id: args.peer_id,
          count: args.count ?? 20,
          offset: args.offset,
          extended: 1,
        });
        break;

      case 'vk_messages_send': {
        // VK drops a second message with the same random_id, so drawing it once
        // per call makes the rate-limit retry inside VKClient safe: a request
        // that did reach VK cannot be delivered twice.
        const messageId = await vk.messagesSend({
          peer_id: args.peer_id,
          message: args.message,
          attachment: args.attachment,
          reply_to: args.reply_to,
          random_id: randomInt(1, 2 ** 31 - 1),
        });
        result = { message_id: messageId };
        break;
      }

      case 'vk_events_listen': {
        // With one token the stream is known before VK is asked which community it is.
        const already = community
          ? communityEvents.get(community.id)
          : single && [...communityEvents.values()][0];
        if (already && !already.stopped) {
          result = { listening: true, community_id: already.groupId, since: already.since };
          break;
        }
        const groupId = community ? community.id : await ownCommunityId(vk);
        const before = await vk.call('groups.getLongPollSettings', { group_id: groupId });
        const types = args.types?.length ? args.types : DEFAULT_EVENT_TYPES;
        const change = Object.fromEntries(types.filter((type) => !before.events?.[type]).map((type) => [type, 1]));
        // Turning Long Poll on picks the API version events are shaped by. When
        // it is on already, another bot may be reading it, so its version stays
        // (several readers are fine: VK hands each its own key, checked live).
        if (!before.is_enabled) Object.assign(change, { enabled: 1, api_version: VK_API_VERSION });
        const changed = Object.keys(change).length > 0;
        if (changed) await vk.call('groups.setLongPollSettings', { group_id: groupId, ...change });
        const now = changed ? await vk.call('groups.getLongPollSettings', { group_id: groupId }) : before;

        const events = new CommunityEvents((method, params) => vk.call(method, params), groupId);
        await events.start();
        communityEvents.set(groupId, events);
        result = {
          listening: true,
          community_id: groupId,
          since: events.since,
          long_poll_turned_on: !before.is_enabled,
          events_on: Object.keys(now.events ?? {}).filter((type) => now.events[type]),
          not_available: types.filter((type) => !now.events?.[type]),
        };
        break;
      }

      case 'vk_events_get': {
        if (!communityEvents.size) {
          throw new Error(
            'Not listening yet: call vk_events_listen first. VK keeps no history, so events are seen only from that moment on.'
          );
        }
        let events;
        const asked = args.community_id;
        if (asked !== undefined && asked !== null && asked !== '') {
          // A short name is known only for a community a token acts as.
          const named = /^-?\d+$/.test(String(asked).trim())
            ? Math.abs(Number(asked))
            : findCommunity(await configuredCommunities(), asked)?.id;
          events = communityEvents.get(named);
          if (!events) throw new Error(`Not listening to community ${asked}: call vk_events_listen with that community first.`);
        } else if (communityEvents.size === 1) {
          [events] = communityEvents.values();
        } else {
          const listened = [...communityEvents.keys()];
          const known = new Map((await configuredCommunities()).map((c) => [c.id, c]));
          throw new Error(
            `Listening to several communities; say which with community_id:\n${listCommunities(
              listened.map((id) => known.get(id) ?? { id, name: `community ${id}` })
            )}`
          );
        }
        result = {
          community_id: events.groupId,
          ...(await events.read({ after: args.after, types: args.types, wait: args.wait, limit: args.limit })),
        };
        break;
      }

      case 'vk_token_info': {
        const info = await detectToken();
        const unavailable = tools
          .map((tool) => ({ tool: tool.name, reason: whyUnreachable(tool.name, info) }))
          .filter((entry) => entry.reason);
        // Several tokens: what each is (the probes hold no token), and the
        // communities they act as — the names community_id takes.
        const several = info.kind === 'several' && {
          communities: (await configuredCommunities()).map(({ id, name, screen_name }) => ({ id, name, screen_name })),
        };
        result = {
          ...info,
          ...several,
          service_key: Boolean(VK_SERVICE_KEY),
          tools: tools.map((tool) => tool.name).filter((name) => !whyUnreachable(name, info)),
          unavailable,
        };
        break;
      }

      case 'vk_messages_mark_as_read':
        result = await vk.messagesMarkAsRead({
          peer_id: args.peer_id,
          mark_conversation_as_read: 1,
        });
        break;

      case 'vk_groups_search':
        result = await vk.groupsSearch({
          q: args.q,
          count: args.count ?? 20,
          offset: args.offset,
          fields: args.fields,
          type: args.type,
          country_id: args.country_id,
          city_id: args.city_id,
          future: args.future,
          sort: args.sort,
        });
        break;

      case 'vk_groups_get_members':
        result = await vk.groupsGetMembers({
          group_id: args.group_id,
          count: args.count ?? 100,
          offset: args.offset,
          fields: args.fields,
          filter: args.filter,
          sort: args.sort ?? 'id_asc',
        });
        break;

      case 'vk_groups_join':
        result = await vk.groupsJoin({
          group_id: args.group_id,
          not_sure: args.not_sure,
        });
        break;

      case 'vk_groups_get':
        result = await vk.groupsGet({
          user_id: args.user_id,
          filter: args.filter,
          fields: args.fields ?? 'description,members_count',
          count: args.count ?? 100,
        });
        break;

      case 'vk_groups_get_by_id':
        result = await vk.groupsGetById({
          group_ids: args.group_ids,
          fields: args.fields ?? 'description,members_count',
        });
        break;

      case 'vk_friends_get':
        result = await vk.friendsGet({
          user_id: args.user_id,
          order: args.order,
          fields: args.fields ?? 'photo_200,online',
          count: args.count ?? 100,
        });
        break;

      case 'vk_newsfeed_get':
        result = await vk.newsfeedGet({
          filters: args.filters ?? 'post',
          count: args.count ?? 20,
          start_from: args.start_from,
        });
        break;

      case 'vk_stats_get':
        result = await vk.statsGet({
          group_id: args.group_id,
          interval: args.interval ?? 'day',
          intervals_count: args.intervals_count ?? 7,
        });
        break;

      case 'vk_photos_get':
        result = await vk.photosGet({
          owner_id: args.owner_id,
          album_id: args.album_id ?? 'wall',
          count: args.count ?? 50,
        });
        break;

      default:
        throw new Error(`Unknown tool: ${name}`);
    }

    return result;
  } catch (error) {
    // Rethrow so the caller can flag it as a tool execution error. Swallowing it
    // into a plain string made every failure look like a successful result.
    throw error;
  }
}

/**
 * VK answers with an object for most methods, a bare array for a few
 * (users.get, stats.get) and the number 1 for "it worked" (wall.delete,
 * groups.join). structuredContent has to be an object, so normalise.
 */
/**
 * VK answers a list request with a total and one page of items, and nothing
 * that says how to reach the next one. The model is left to either stop at the
 * first page believing it has everything, or invent an offset. This states the
 * arithmetic: what came back, where it started, and the offset that continues
 * from here — null when the page is the last.
 */
function paginationFor(args, result) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.items)) return null;

  // The newsfeed pages by cursor, not by offset: VK hands back the token for
  // the next page and an offset means nothing there.
  if (result.next_from) return { returned: result.items.length, next_from: result.next_from };

  if (typeof result.count !== 'number') return null;

  const offset = Number(args.offset) || 0;
  const returned = result.items.length;
  const next = offset + returned;
  return {
    total: result.count,
    returned,
    offset,
    // A page that came back empty means VK has nothing more to give, whatever
    // the total says — some endpoints count matches the token cannot read.
    next_offset: returned > 0 && next < result.count ? next : null,
  };
}

function toStructuredContent(result) {
  if (result === null || result === undefined) return {};
  if (Array.isArray(result)) return { items: result };
  if (typeof result !== 'object') return { success: Boolean(result) };
  return result;
}

// ============================================
// PROMPTS
// ============================================

// Prompts are the entry points a user sees in their client. They exist so that
// someone who has never read the tool list can still get something useful out
// of the server on the first try.
const prompts = [
  {
    name: 'community_digest',
    title: 'Digest a VK community',
    description: 'Summarise what a community has been posting lately, with themes and standout posts.',
    needs: ['vk_groups_get_by_id', 'vk_wall_get'],
    arguments: [
      { name: 'community', description: 'Short address or numeric ID, e.g. apiclub', required: true },
      { name: 'count', description: 'How many recent posts to read (default 20)', required: false },
    ],
    build: ({ community, count = '20' }) =>
      `Read the last ${count} posts from the VK community "${community}" and write a digest.\n\n` +
      `Use vk_groups_get_by_id to identify the community, then vk_wall_get with domain="${community}" ` +
      `and count=${count}.\n\n` +
      'Cover: what the community is about, the recurring themes across these posts, ' +
      'the two or three posts that stand out and why, and the posting cadence. ' +
      'Quote sparingly and link posts as https://vk.com/wall{owner_id}_{post_id}.',
  },
  {
    name: 'engagement_report',
    title: 'Analyse engagement',
    description: 'Find which posts resonated and what they have in common.',
    needs: ['vk_wall_get'],
    arguments: [
      { name: 'community', description: 'Short address or numeric ID', required: true },
      { name: 'count', description: 'How many recent posts to consider (default 50)', required: false },
    ],
    build: ({ community, count = '50' }) =>
      `Analyse engagement for the VK community "${community}".\n\n` +
      `Fetch the last ${count} posts with vk_wall_get (domain="${community}", count=${count}). ` +
      'Each post carries likes, reposts, comments and views counts — rank by likes and by ' +
      'comments separately, since they measure different things.\n\n' +
      'Report: the top five posts by each measure, what the winners have in common ' +
      '(format, length, media, time of day, topic), what the weakest posts share, and ' +
      'two concrete recommendations. Base every claim on the numbers you fetched, not on assumptions.',
  },
  {
    name: 'audience_snapshot',
    title: 'Describe a community audience',
    description: 'Sample the members of a community and describe who they are.',
    needs: ['vk_groups_get_by_id', 'vk_groups_get_members'],
    arguments: [
      { name: 'community', description: 'Short address or numeric ID', required: true },
      { name: 'sample', description: 'How many members to sample (default 200)', required: false },
    ],
    build: ({ community, sample = '200' }) =>
      `Describe the audience of the VK community "${community}".\n\n` +
      `Use vk_groups_get_by_id for the size and topic, then vk_groups_get_members with ` +
      `group_id="${community}", count=${sample} and fields="sex,city,bdate,last_seen" to sample members.\n\n` +
      'Report the split by sex, the most common cities, a rough age picture from bdate where ' +
      'present, and how many look active from last_seen. ' +
      `State explicitly that this is a sample of ${sample}, not the whole audience, and note ` +
      'that VK hides some fields, so percentages are of the members who exposed that field.',
  },
  {
    name: 'publish_post',
    title: 'Publish a post to a community',
    description: 'Draft a post, show it for approval, and publish it once you say so.',
    needs: ['vk_groups_get_by_id', 'vk_wall_post'],
    arguments: [
      { name: 'community', description: 'Community short address or numeric ID', required: true },
      { name: 'about', description: 'What the post should say', required: true },
      { name: 'image', description: 'Optional image URL or local file path', required: false },
    ],
    // A community token posts but reads no wall and uploads no photo, so the
    // steps that need those are offered only when the tokens reach them.
    build: ({ community, about, image }, can) => {
      const upload = image && can('vk_photos_upload_wall');
      return (
        `Write and publish a VK post for the community "${community}" about: ${about}\n\n` +
        `First use vk_groups_get_by_id with group_ids="${community}" to get its numeric ID` +
        (can('vk_wall_get')
          ? ', and read the last few posts with vk_wall_get so the new one matches the tone and length ' +
            'that community actually uses.\n\n'
          : '.\n\n') +
        (upload
          ? `Upload the image with vk_photos_upload_wall (group_id = the positive community ID, image="${image}") ` +
            'and keep the attachment string it returns.\n\n'
          : '') +
        (image && !upload
          ? `The image (${image}) cannot go into the post: VK refuses this token photo uploads. ` +
            'Say so when you show the draft.\n\n'
          : '') +
        'Then show me the draft and wait for my approval — do not publish first and ask after. ' +
        'Once I approve, publish with vk_wall_post using owner_id = minus the community ID ' +
        '(a community is negative there) and from_group=true, so it appears as the community' +
        (upload ? ', and attachments = the string from the upload step' : '') +
        '. Finish by giving me the link: https://vk.com/wall{owner_id}_{post_id}.'
      );
    },
  },
  {
    name: 'find_communities',
    title: 'Find communities on a topic',
    description: 'Search VK communities on a topic and compare the candidates.',
    needs: ['vk_groups_search', 'vk_groups_get_by_id'],
    arguments: [
      { name: 'topic', description: 'What to search for, e.g. indie music', required: true },
      { name: 'count', description: 'How many candidates to compare (default 10)', required: false },
    ],
    build: ({ topic, count = '10' }) =>
      `Find VK communities about "${topic}".\n\n` +
      `Search with vk_groups_search (q="${topic}", count=${count}), then pull details for the ` +
      'candidates with vk_groups_get_by_id using fields="description,members_count,activity".\n\n' +
      'Present a table of name, members, activity and a one-line description, ordered by size. ' +
      'Then say which two or three are worth following and why. ' +
      'Flag any that look dormant or spammy rather than silently including them.',
  },
  {
    name: 'community_inbox',
    title: 'Work through the community inbox',
    description: 'Go through unread messages to your community, summarise each, and draft replies for you to approve.',
    needs: ['vk_messages_get_conversations', 'vk_messages_get_history', 'vk_messages_send', 'vk_messages_mark_as_read'],
    arguments: [
      { name: 'count', description: 'How many conversations to go through (default 10)', required: false },
      { name: 'tone', description: 'How replies should sound, e.g. friendly and brief', required: false },
    ],
    build: ({ count = '10', tone }) =>
      'Help me work through my VK community inbox.\n\n' +
      `List the unread conversations with vk_messages_get_conversations (filter="unread", count=${count}). ` +
      'For each, read the recent messages with vk_messages_get_history (peer_id from the conversation) ' +
      'and name the person from profiles.\n\n' +
      'Give me one short block per conversation: who, what they want, and a draft reply' +
      (tone ? ` in this tone: ${tone}` : '') +
      '. Group the ones that need the same answer. Do not send anything yet.\n\n' +
      'When I approve a draft — as written or edited — send it with vk_messages_send, then mark that ' +
      'conversation read with vk_messages_mark_as_read. Never send a reply I have not seen.',
  },
];


// ============================================
// SERVER SETUP
// ============================================

// One instance per connection. serveStdio decides the protocol era from the
// opening exchange (initialize for 2025 clients, server/discover for the
// 2026-07-28 revision) and pins the instance this factory returns, so the
// same handlers serve both.
function buildServer() {
  const server = new Server(
    { name: 'vk-mcp-server', version: VERSION },
    { capabilities: { tools: {}, prompts: {}, resources: {} } }
  );

  server.setRequestHandler('tools/list', async () => ({ tools: await listedTools() }));

  server.setRequestHandler('resources/list', async () => ({
    resources: UI_RESOURCES.map(({ file, ...resource }) => resource),
  }));

  server.setRequestHandler('resources/read', async (request) => {
    const resource = UI_RESOURCES.find((r) => r.uri === request.params.uri);
    if (!resource) throw new Error(`Unknown resource: ${request.params.uri}`);

    const text = await readFile(path.join(UI_DIR, resource.file), 'utf8');
    return {
      contents: [
        { uri: resource.uri, mimeType: resource.mimeType, text, _meta: resource._meta },
      ],
    };
  });

  // Prompts follow the token like tools do: one built on a wall read would
  // send the model to a tool it cannot see.
  server.setRequestHandler('prompts/list', async () => {
    const info = await settledTokenInfo();
    return {
      prompts: prompts
        .filter((prompt) => prompt.needs.every((name) => offered(name, info)))
        .map(({ build, needs, ...prompt }) => prompt),
    };
  });

  server.setRequestHandler('prompts/get', async (request) => {
    const prompt = prompts.find((p) => p.name === request.params.name);
    if (!prompt) throw new Error(`Unknown prompt: ${request.params.name}`);

    const args = request.params.arguments || {};
    const missing = (prompt.arguments || [])
      .filter((a) => a.required && !args[a.name])
      .map((a) => a.name);
    if (missing.length) {
      throw new Error(`Missing required argument(s) for ${prompt.name}: ${missing.join(', ')}`);
    }

    const info = await settledTokenInfo();
    const text = prompt.build(args, (name) => offered(name, info));
    return {
      description: prompt.description,
      messages: [{ role: 'user', content: { type: 'text', text } }],
    };
  });

  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args } = request.params;

    try {
      const result = await handleToolCall(name, args || {});
      const pagination = paginationFor(args || {}, result);
      const payload = pagination ? { ...result, pagination } : result;
      const response = {
        // Text stays for clients that do not read structuredContent yet.
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
      if (OUTPUT_SCHEMAS[name]) {
        response.structuredContent = toStructuredContent(payload);
      }
      return response;
    } catch (error) {
      // A failed VK call is a tool execution error, not a protocol error: the
      // model sees it, can explain it or retry with different arguments. Without
      // isError the client treats the message as a successful result.
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: error.message }, null, 2) }],
        isError: true,
      };
    }
  });

  return server;
}

async function main() {
  serveStdio(buildServer);
  // A poll held open for VK would keep the process alive after the client
  // hangs up, polling for nobody. Stop listening when stdin ends.
  const hangUp = () => communityEvents.forEach((events) => events.stop('the client disconnected'));
  process.stdin.once('end', hangUp);
  process.stdin.once('close', hangUp);
  console.error('VK MCP Server running on stdio');
  if (!VK_ACCESS_TOKEN && !VK_SERVICE_KEY) {
    console.error('No VK_ACCESS_TOKEN set — tools are listed but will fail when called.');
    console.error('See docs/SETUP.md: a community token takes three clicks in the community settings.');
  } else if (!VK_ACCESS_TOKEN) {
    console.error('Only VK_SERVICE_KEY set — public reads work, anything that writes will be refused.');
  }
}

main().catch((error) => {
  console.error('Server error:', error);
  process.exit(1);
});

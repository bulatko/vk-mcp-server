/**
 * Several communities in one server
 *
 * VK_ACCESS_TOKEN may list the tokens of several communities. Each token is
 * probed like a single one is; a tool that acts as a community goes out with
 * the token of the community it names (community_id, or owner_id/group_id),
 * and a write that names none is refused rather than guessed. The fake VK
 * below tells the tokens apart by params.access_token, which is what shows
 * where each call went.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from '@jest/globals';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Client } from '@modelcontextprotocol/client';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.js');

/** Community tokens: vk1.a.club<id>_not_real acts as community <id>. */
const tokenOf = (id) => `vk1.a.club${id}_not_real`;
const NAMES = { 101: ['Alpha', 'alpha_club'], 202: ['Beta', 'beta_club'], 303: ['Gamma', 'gamma_club'] };
const groupOf = (token) => {
  const id = Number(/^vk1\.a\.club(\d+)_not_real$/.exec(token)?.[1]);
  if (!id) return null;
  const [name, screen] = NAMES[id] ?? [`Club ${id}`, `club_${id}`];
  return { id, name, screen_name: screen };
};
const A = tokenOf(101);
const B = tokenOf(202);
const C = tokenOf(303);
const USER = 'user_token_not_real';
const INVALID = 'invalid_token_not_real';

const refuse = (code, msg) => ({ error: { error_code: code, error_msg: msg } });
const groupAuth = refuse(27, 'Group authorization failed: method is unavailable with group auth.');

let http;
let received = [];
let inFlight = 0;
let mostInFlight = 0;
/** Events waiting on each community's event server. */
let queues = {};
/** Tokens whose next probe VK fails. */
let failFirstProbe = new Set();

const update = (groupId, type, object = {}) => ({ type, object, group_id: groupId, event_id: `e${Math.random()}` });

/** What VK answers, by token and method. */
const answer = async (token, method) => {
  // A probe that fails once: HTTP 500 on the first groups.getTokenPermissions of these tokens.
  if (method === 'groups.getTokenPermissions' && failFirstProbe.delete(token)) return null;
  const group = groupOf(token);
  // Community 404's probe fails: VK answers it with an internal error.
  if (group?.id === 404 && method === 'groups.getTokenPermissions') return refuse(10, 'Internal server error');
  if (group) {
    switch (method) {
      case 'groups.getTokenPermissions':
        // Held a moment, so probes that run together overlap here.
        inFlight += 1;
        mostInFlight = Math.max(mostInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 40));
        inFlight -= 1;
        return { response: { mask: 4096, permissions: [{ name: 'messages', setting: 4096 }] } };
      case 'groups.getById':
        return { response: { groups: [group] } };
      case 'users.get':
        // A community token has no user behind it: VK answers with nobody.
        return { response: [] };
      case 'wall.post':
        return { response: { post_id: group.id * 10 } };
      case 'wall.createComment':
        return { response: { comment_id: 1 } };
      case 'messages.send':
        return { response: 555 };
      case 'messages.getConversations':
        return { response: { count: 0, items: [] } };
      case 'groups.getLongPollSettings':
        return { response: { is_enabled: true, api_version: '5.199', events: { wall_reply_new: 1, like_add: 1 } } };
      case 'groups.setLongPollSettings':
        return { response: 1 };
      case 'groups.getLongPollServer':
        return { response: { server: `http://127.0.0.1:${http.address().port}/lp/${group.id}`, key: 'k', ts: '1' } };
      default:
        return groupAuth;
    }
  }
  if (token === USER) {
    if (method === 'users.get') return { response: [{ id: 7, first_name: 'Ivan' }] };
    if (method === 'stats.get') return { response: [{ period_from: 1 }] };
    if (method === 'wall.post') return { response: { post_id: 1 } };
    return refuse(15, 'Access denied: no access to call this method');
  }
  return refuse(5, 'User authorization failed: invalid access_token (4).');
};

/** A community's event server: answers at once when something is queued, else after a short hold. */
const poll = async (groupId, res) => {
  // Looked up afresh each time: beforeEach replaces the queues under a held poll.
  const queue = () => (queues[groupId] ??= []);
  for (let held = 0; !queue().length && held < 200; held += 20) {
    await new Promise((r) => setTimeout(r, 20));
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ ts: String(Date.now()), updates: queue().splice(0) }));
};

beforeAll(async () => {
  http = createServer((req, res) => {
    const lp = /^\/lp\/(\d+)/.exec(req.url);
    if (lp) {
      poll(Number(lp[1]), res);
      return;
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const method = req.url.replace(/^\/+/, '');
      const params = Object.fromEntries(new URLSearchParams(body));
      received.push({ method, token: params.access_token, params });
      const reply = await answer(params.access_token, method);
      if (!reply) {
        res.statusCode = 500;
        res.end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((r) => http.listen(0, '127.0.0.1', r));
});

afterAll(async () => {
  await new Promise((r) => http.close(r));
});

beforeEach(() => {
  received = [];
  queues = {};
  inFlight = 0;
  mostInFlight = 0;
  failFirstProbe = new Set();
});

/** Starts the server with VK_ACCESS_TOKEN set to value, runs fn with a client, closes it. */
const withServer = async (value, fn, extra = {}) => {
  const env = { ...process.env, VK_API_BASE: `http://127.0.0.1:${http.address().port}`, VK_ACCESS_TOKEN: value };
  delete env.VK_SERVICE_KEY;
  delete env.VK_PROBE_RETRY_MS;
  Object.assign(env, extra);
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env });
  const client = new Client({ name: 'multi-community-tests', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
};

const call = async (client, name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  return { isError: !!res.isError, text: res.content[0].text, body: JSON.parse(res.content[0].text), structured: res.structuredContent };
};

const sent = (method) => received.filter((r) => r.method === method);

describe('several community tokens', () => {
  it('posts as the community named by community_id, by id or short name, on its own wall', async () => {
    await withServer(`${A},${B}`, async (client) => {
      const first = await call(client, 'vk_wall_post', { message: 'hi', community_id: '101' });
      expect(first.isError).toBe(false);
      const second = await call(client, 'vk_wall_post', { message: 'hi', community_id: 'beta_club' });
      expect(second.isError).toBe(false);
    });
    expect(sent('wall.post').map((r) => [r.token, r.params.owner_id])).toEqual([
      [A, '-101'],
      [B, '-202'],
    ]);
  }, 30000);

  it('takes the community from a negative owner_id when community_id is left out', async () => {
    await withServer(`${A},${B}`, async (client) => {
      expect((await call(client, 'vk_wall_post', { message: 'hi', owner_id: -202 })).isError).toBe(false);
    });
    expect(sent('wall.post').map((r) => [r.token, r.params.owner_id])).toEqual([[B, '-202']]);
  }, 30000);

  it('refuses to guess whose name to post in, listing the communities, and sends nothing', async () => {
    await withServer(`${A},${B}`, async (client) => {
      const { isError, body } = await call(client, 'vk_wall_post', { message: 'hi' });
      expect(isError).toBe(true);
      expect(body.error).toMatch(/community_id/);
      expect(body.error).toContain('101 — Alpha (alpha_club)');
      expect(body.error).toContain('202 — Beta (beta_club)');
    });
    expect(sent('wall.post')).toEqual([]);
  }, 30000);

  it('refuses a community no token acts as, before anything reaches VK', async () => {
    await withServer(`${A},${B}`, async (client) => {
      const { isError, body } = await call(client, 'vk_messages_send', { peer_id: 5, message: 'hi', community_id: '999' });
      expect(isError).toBe(true);
      expect(body.error).toMatch(/999/);
      expect(body.error).toContain('alpha_club');
    });
    expect(sent('messages.send')).toEqual([]);
  }, 30000);

  it('reads the inbox of the community asked for, also given as -id', async () => {
    await withServer(`${A},${B}`, async (client) => {
      expect((await call(client, 'vk_messages_get_conversations', { community_id: '202' })).isError).toBe(false);
      expect((await call(client, 'vk_messages_send', { peer_id: 5, message: 'hi', community_id: '-101' })).isError).toBe(false);
    });
    expect(sent('messages.getConversations').map((r) => r.token)).toEqual([B]);
    expect(sent('messages.send').map((r) => r.token)).toEqual([A]);
  }, 30000);

  it('keeps the events of each community apart and asks which one when several are watched', async () => {
    await withServer(`${A},${B}`, async (client) => {
      expect((await call(client, 'vk_events_listen', { community_id: '101' })).structured.community_id).toBe(101);
      expect((await call(client, 'vk_events_listen', { community_id: 'beta_club' })).structured.community_id).toBe(202);
      expect(sent('groups.getLongPollServer').map((r) => [r.token, r.params.group_id])).toEqual([
        [A, '101'],
        [B, '202'],
      ]);

      queues[101] = [update(101, 'like_add', { liker_id: 1 })];
      queues[202] = [update(202, 'wall_reply_new', { id: 2 })];

      const unsaid = await call(client, 'vk_events_get');
      expect(unsaid.isError).toBe(true);
      expect(unsaid.body.error).toMatch(/community_id/);
      expect(unsaid.body.error).toContain('101');
      expect(unsaid.body.error).toContain('202');

      const { isError, structured } = await call(client, 'vk_events_get', { community_id: '202', wait: 5 });
      expect(isError).toBe(false);
      expect(structured.community_id).toBe(202);
      expect(structured.events.map((e) => e.type)).toEqual(['wall_reply_new']);

      const notListened = await call(client, 'vk_events_get', { community_id: '303' });
      expect(notListened.isError).toBe(true);
      expect(notListened.body.error).toMatch(/vk_events_listen/);

      // Listening again to one already watched starts nothing new.
      expect((await call(client, 'vk_events_listen', { community_id: '101' })).structured.listening).toBe(true);
      expect(sent('groups.getLongPollServer')).toHaveLength(2);
    });
  }, 30000);

  it('describes every token and community in vk_token_info without giving a token away', async () => {
    await withServer(`${A},${B}`, async (client) => {
      const { isError, text, structured } = await call(client, 'vk_token_info');
      expect(isError).toBe(false);
      expect(structured.kind).toBe('several');
      expect(structured.tokens.map((t) => t.kind)).toEqual(['community', 'community']);
      expect(structured.communities).toEqual([
        { id: 101, name: 'Alpha', screen_name: 'alpha_club' },
        { id: 202, name: 'Beta', screen_name: 'beta_club' },
      ]);
      expect(structured.tools).toContain('vk_messages_send');
      for (const token of [A, B]) {
        expect(text).not.toContain(token);
        expect(text).not.toContain(token.slice(6, 16));
      }
    });
  }, 30000);

  it('splits VK_ACCESS_TOKEN on commas and whitespace, dropping blanks and repeats', async () => {
    await withServer(`${A}, ${B}\n${B}  `, async (client) => {
      const { structured } = await call(client, 'vk_token_info');
      expect(structured.tokens).toHaveLength(2);
      expect(structured.communities.map((c) => c.id)).toEqual([101, 202]);
    });
    expect(new Set(received.map((r) => r.token))).toEqual(new Set([A, B]));
  }, 30000);

  it('sends reads to the user token next to a community one, and lists what either reaches', async () => {
    await withServer(`${A},${USER}`, async (client) => {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(['vk_stats_get', 'vk_messages_send', 'vk_wall_post']));
      expect((await call(client, 'vk_stats_get', { group_id: '101' })).isError).toBe(false);
      // The only community answers its inbox without being named.
      expect((await call(client, 'vk_messages_send', { peer_id: 5, message: 'hi' })).isError).toBe(false);
    });
    expect(sent('stats.get').map((r) => r.token)).toEqual([USER]);
    expect(sent('messages.send').map((r) => r.token)).toEqual([A]);
  }, 30000);

  it('keeps working with the other tokens when VK rejects one, and reports that one as unknown', async () => {
    await withServer(`${A}\n${INVALID}\n${C}`, async (client) => {
      const { structured, text } = await call(client, 'vk_token_info');
      expect(structured.tokens.map((t) => t.kind)).toEqual(['community', 'unknown', 'community']);
      expect(structured.tokens[1].reason).toMatch(/error 5/);
      expect(text).not.toContain(INVALID);
      expect(structured.communities.map((c) => c.id)).toEqual([101, 303]);

      expect((await call(client, 'vk_wall_post', { message: 'hi', community_id: 'gamma_club' })).isError).toBe(false);
      expect((await call(client, 'vk_messages_send', { peer_id: 5, message: 'hi', community_id: '101' })).isError).toBe(false);
      // A rejected token is not where unnamed writes go.
      expect((await call(client, 'vk_wall_post', { message: 'hi' })).isError).toBe(true);
    });
    expect(sent('wall.post').map((r) => [r.token, r.params.owner_id])).toEqual([[C, '-303']]);
    expect(sent('messages.send').map((r) => r.token)).toEqual([A]);
  }, 30000);

  it('probes many tokens at most eight at a time and cuts the list of communities at twenty', async () => {
    const ids = Array.from({ length: 23 }, (_, i) => 1000 + i);
    await withServer(ids.map(tokenOf).join(','), async (client) => {
      const { isError, body } = await call(client, 'vk_messages_send', { peer_id: 5, message: 'hi' });
      expect(isError).toBe(true);
      const lines = body.error.split('\n');
      expect(lines).toContain('1019 — Club 1019 (club_1019)');
      expect(lines).not.toContain('1020 — Club 1020 (club_1020)');
      expect(lines).toContain('…and 3 more — vk_token_info lists all');
      expect(lines.filter((l) => / — Club /.test(l))).toHaveLength(20);

      const { structured } = await call(client, 'vk_token_info');
      expect(structured.communities).toHaveLength(23);
    });
    expect(sent('groups.getTokenPermissions')).toHaveLength(23);
    expect(mostInFlight).toBeGreaterThan(1);
    expect(mostInFlight).toBeLessThanOrEqual(8);
    expect(sent('messages.send')).toEqual([]);
  }, 30000);

  it('offers community_id on exactly the tools that act as a community', async () => {
    const tools = await withServer('', async (client) => (await client.listTools()).tools);
    const taking = tools.filter((t) => t.inputSchema.properties?.community_id).map((t) => t.name).sort();
    expect(taking).toEqual([
      'vk_events_get',
      'vk_events_listen',
      'vk_messages_get_conversations',
      'vk_messages_get_history',
      'vk_messages_mark_as_read',
      'vk_messages_send',
      'vk_stories_post_photo',
      'vk_stories_post_video',
      'vk_wall_create_comment',
      'vk_wall_post',
    ]);
    for (const t of tools) {
      if (t.inputSchema.properties?.community_id) expect(t.inputSchema.properties.community_id.type).toBe('string');
    }
  }, 30000);

  it('checks each token on its own in --check', async () => {
    const env = { ...process.env, VK_API_BASE: `http://127.0.0.1:${http.address().port}`, VK_ACCESS_TOKEN: `${A},${INVALID}\n${B}` };
    delete env.VK_SERVICE_KEY;
    const { code, stderr } = await new Promise((resolve) => {
      execFile(process.execPath, [SERVER, '--check'], { env, timeout: 20000 }, (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stderr })
      );
    });
    expect(stderr).toContain('Checking 3 tokens');
    expect(stderr).toMatch(/Token 1 of 3[^\n]*\n✓ Community token — acting as "Alpha" \(id 101\)/);
    expect(stderr).toMatch(/Token 2 of 3[^\n]*\n✗ VK rejected the token: error 5/);
    expect(stderr).toMatch(/Token 3 of 3[^\n]*\n✓ Community token — acting as "Beta" \(id 202\)/);
    for (const token of [A, B, INVALID]) expect(stderr).not.toContain(token);
    // A rejected token fails the check, as it does alone.
    expect(code).toBe(1);
  }, 30000);

  it('does not let a token whose probe failed comment in its name unasked', async () => {
    await withServer([404, 202, 303].map(tokenOf).join(','), async (client) => {
      const { structured } = await call(client, 'vk_token_info');
      expect(structured.tokens.map((t) => t.kind)).toEqual(['unknown', 'community', 'community']);
      const { isError, body } = await call(client, 'vk_wall_create_comment', { owner_id: 7, post_id: 1, message: 'hi' });
      expect(isError).toBe(true);
      expect(body.error).toMatch(/community_id/);
    });
    expect(sent('wall.createComment')).toEqual([]);
  }, 30000);

  it('does not post as the user when the post names no wall, and does when it names one outside the communities', async () => {
    await withServer(`${USER},${A},${B}`, async (client) => {
      const unnamed = await call(client, 'vk_wall_post', { message: 'hi' });
      expect(unnamed.isError).toBe(true);
      expect(unnamed.body.error).toContain('Several communities are configured');
      expect(unnamed.body.error).toContain('owner_id');
      expect(sent('wall.post')).toEqual([]);

      expect((await call(client, 'vk_wall_post', { message: 'hi', owner_id: -999 })).isError).toBe(false);
    });
    expect(sent('wall.post').map((r) => [r.token, r.params.owner_id])).toEqual([[USER, '-999']]);
  }, 30000);

  it('asks between one community and a user token instead of guessing, and keeps the inbox to the community', async () => {
    await withServer(`${USER},${A}`, async (client) => {
      const { isError, body } = await call(client, 'vk_wall_post', { message: 'hi' });
      expect(isError).toBe(true);
      expect(body.error).not.toContain('Several communities');
      expect(body.error).toContain('101 — Alpha (alpha_club)');
      expect(body.error).toContain('owner_id');
      expect((await call(client, 'vk_messages_get_conversations')).isError).toBe(false);
    });
    expect(sent('wall.post')).toEqual([]);
    expect(sent('messages.getConversations').map((r) => r.token)).toEqual([A]);
  }, 30000);

  it('asks VK again about a token whose probe failed, and then acts with it', async () => {
    failFirstProbe.add(B);
    await withServer(`${A},${B}`, async (client) => {
      await client.listTools();
      expect((await call(client, 'vk_wall_post', { message: 'hi', community_id: '202' })).isError).toBe(false);
    }, { VK_PROBE_RETRY_MS: '0' });
    expect(sent('groups.getTokenPermissions').filter((r) => r.token === B)).toHaveLength(2);
    expect(sent('wall.post').map((r) => [r.token, r.params.owner_id])).toEqual([[B, '-202']]);
  }, 30000);

  it('does not ask again before the retry interval is up', async () => {
    failFirstProbe.add(B);
    await withServer(`${A},${B}`, async (client) => {
      await client.listTools();
      const { isError } = await call(client, 'vk_wall_post', { message: 'hi', community_id: '202' });
      expect(isError).toBe(true);
      const { structured } = await call(client, 'vk_token_info');
      expect(structured.tokens.map((t) => t.kind)).toEqual(['community', 'unknown']);
    });
    expect(sent('groups.getTokenPermissions').filter((r) => r.token === B)).toHaveLength(1);
    expect(sent('wall.post')).toEqual([]);
  }, 30000);

  it('lists only what the live tokens reach when VK rejected one of them', async () => {
    const names = await withServer(`${A},${INVALID}`, async (client) => (await client.listTools()).tools.map((t) => t.name));
    expect(names).toContain('vk_wall_post');
    expect(names).not.toContain('vk_stats_get');
    expect(names).not.toContain('vk_wall_edit');
  }, 30000);
});

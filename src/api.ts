import type { Env } from './index';
import { canSeePlan, isSuperadmin, logActivity, THEMES, type User } from './db';
import { HttpError, json, assertBodySize } from './http';
import { getLiveChannels, syncTwitchVods } from './vods';
import { listDrafts, playerGames, relinkDraftPlayers, saveDraft, summarizeGames, teamGameCheck, validateDraft, type DraftInput } from './drafts';
import { getChampionData } from './champions';
import { gamesMissingBans, getBanShot, resolveBans } from './banshots';
import { importDrafterSeries } from './drafter';
import { listSchedule, opponentLabel, requireOpponent, scheduleFields } from './schedule';
import { freeSlot, listTournament, SLOTS, tournamentFields, tournamentLabel } from './tournament';
import {
  addDeckImage, createDeck, createFolder, createShot, deleteDeck, getDeckImage, updateDeck, deleteFolder, deleteMap, deleteNote, deleteRunePage, deleteShot, getMapImage, getShotImage, loadCoaching,
  mapVersion, renameFolder, resetMapImage, saveMap, saveNote, savePool, saveRunePage, setMapImage, updateShot, saveIdentity, deleteIdentity, listIdentities,
} from './coaching';
import { getRuneData } from './runes';
import { handleQueueApi, streamGuard } from './queue';
import { handlePlanApi } from './plan';
import { handleDraftBoardsApi } from './draftboards';
import { handleCommentatorApi, isCommentator } from './commentator';

/** API paths that carry no scouting data: allowed even while live on Twitch without permission. */
const STREAM_FREE = new Set(['/api/me', '/api/me/theme', '/api/live', '/api/champions']);

const ROLES = ['TOP', 'JUNGLE', 'MID', 'ADC', 'SUPPORT', 'SUB'] as const;
const REGIONS = ['EUNE', 'EUW'] as const;

export async function handleApi(req: Request, env: Env, url: URL, user: User): Promise<Response> {
  try {
    // Everyone picks his own look of the web, commentators included (their API is otherwise read-only).
    if (url.pathname === '/api/me/theme' && req.method === 'PUT') return await setTheme(req, env, user);
    // Stream guard for the whole app: a user live on Twitch without the "Smí streamovat" permission gets no
    // scouting data (teams, players, stats, drafts, VODs, coaching…). Queue scouting has its own guard.
    const path = url.pathname.replace(/\/+$/, '');
    if (path === '/api/stream') return json({ stream: await streamGuard(env, user) });
    if (!STREAM_FREE.has(path) && !path.startsWith('/api/queue')) {
      const guard = await streamGuard(env, user);
      if (guard.hidden) {
        throw new HttpError(423, 'live', 'Jsi live na Twitchi – bez povolení se statistiky na streamu nezobrazují. Povolení dává kouč v Uživatelích („Smí streamovat“).');
      }
    }
    if (isCommentator(user)) return await handleCommentatorApi(req, env, url, () => route(req, env, url, user));
    return await route(req, env, url, user);
  } catch (err) {
    if (err instanceof HttpError) return json({ error: err.code, message: err.message }, err.status);
    console.error('API error', err);
    return json({ error: 'internal_error' }, 500);
  }
}

async function setTheme(req: Request, env: Env, user: User): Promise<Response> {
  if (!req.headers.get('Content-Type')?.includes('application/json')) throw new HttpError(415, 'json_required', 'Expected application/json');
  const body = await readBody(req);
  const theme = String(body.theme ?? '');
  if (!(THEMES as readonly string[]).includes(theme)) throw new HttpError(400, 'invalid', 'Neznámý vzhled.');
  await env.DB.prepare('UPDATE users SET theme = ? WHERE id = ?').bind(theme === 'default' ? null : theme, user.id).run();
  return json({ ok: true, theme });
}

async function route(req: Request, env: Env, url: URL, user: User): Promise<Response> {
  const db = env.DB;
  const method = req.method;
  const path = url.pathname.replace(/\/+$/, '');
  const actor = { kind: 'user' as const, userId: user.id };
  let m: RegExpMatchArray | null;

  if (method !== 'GET' && method !== 'DELETE' && !req.headers.get('Content-Type')?.includes('application/json')) {
    throw new HttpError(415, 'json_required', 'Expected application/json');
  }

  // --- me ---------------------------------------------------------------
  if (path === '/api/me' && method === 'GET') return json({ user: { ...user, is_superadmin: isSuperadmin(env, user), can_plan: canSeePlan(env, user), is_commentator: isCommentator(user) } });

  // --- users (allowlist, admin only) -------------------------------------
  if (path === '/api/users') {
    requireAdmin(user);
    const superadmin = isSuperadmin(env, user);
    if (method === 'GET') {
      // Hidden users (added quietly by a superadmin) are listed only for superadmins – admins don't see them at all.
      const { results } = await db
        .prepare(
          `SELECT id, twitch_login, display_name, avatar_url, role, can_stream, commentator, hidden, created_at, last_login_at FROM users
            ${superadmin ? '' : 'WHERE hidden = 0'} ORDER BY role, commentator, twitch_login`,
        )
        .all<Record<string, unknown> & { twitch_login: string; hidden: number }>();
      return json({
        users: results.map(({ hidden, ...u }) => ({ ...u, is_superadmin: isSuperadmin(env, u), ...(superadmin ? { hidden } : {}) })),
      });
    }
    if (method === 'POST') {
      const body = await readBody(req);
      const login = normalizeChannel(body.twitch_login, 'twitch.tv');
      if (!login) throw new HttpError(400, 'invalid', 'Zadej Twitch login.');
      const role = body.role === 'admin' ? 'admin' : 'member';
      const commentator = body.role === 'commentator' ? 1 : 0; // Komentátor: a member limited to the opposing teams
      if (role === 'admin' && !superadmin) throw new HttpError(403, 'forbidden', 'Admina může přidat jen superadmin.');
      const hidden = superadmin && body.hidden ? 1 : 0; // only a superadmin can add someone quietly
      const res = await db
        .prepare('INSERT INTO users (twitch_login, role, commentator, hidden, added_by) VALUES (?, ?, ?, ?, ?) ON CONFLICT(twitch_login) DO NOTHING')
        .bind(login, role, commentator, hidden, user.id)
        .run();
      if (!res.meta.changes) throw new HttpError(409, 'exists', 'Tenhle uživatel už v seznamu je.');
      await logActivity(db, actor, 'user.add', 'user', res.meta.last_row_id, { login, role: commentator ? 'commentator' : role, hidden: !!hidden });
      return json({ ok: true }, 201);
    }
  }
  if ((m = path.match(/^\/api\/users\/(\d+)$/)) && (method === 'PATCH' || method === 'DELETE')) {
    // To anyone but a superadmin a hidden user doesn't exist.
    if (!isSuperadmin(env, user)) {
      const h = await db.prepare('SELECT hidden FROM users WHERE id = ?').bind(Number(m[1])).first<{ hidden: number }>();
      if (h?.hidden) throw new HttpError(404, 'not_found', 'Uživatel neexistuje.');
    }
  }
  if ((m = path.match(/^\/api\/users\/(\d+)$/)) && method === 'PATCH') {
    const body = await readBody(req);
    const id = Number(m[1]);
    // Hide / show a user on the Uživatelé page – superadmin only.
    if ('hidden' in body) {
      if (!isSuperadmin(env, user)) throw new HttpError(403, 'forbidden', 'Skrývat uživatele může jen superadmin.');
      await db.prepare('UPDATE users SET hidden = ? WHERE id = ?').bind(body.hidden ? 1 : 0, id).run();
      await logActivity(db, actor, 'user.hidden', 'user', id, { hidden: !!body.hidden });
      return json({ ok: true });
    }
    // Role of an existing user: Člen / Komentátor / Admin. Admins switch members and commentators;
    // making someone admin or taking admin away is up to a superadmin. Nobody changes himself or a superadmin.
    if ('role' in body) {
      requireAdmin(user);
      const next = body.role === 'admin' ? 'admin' : body.role === 'commentator' ? 'commentator' : body.role === 'member' ? 'member' : null;
      if (!next) throw new HttpError(400, 'invalid', 'Neznámá role.');
      if (id === user.id) throw new HttpError(400, 'self', 'Svoji roli si změnit nemůžeš.');
      const target = await db.prepare('SELECT twitch_login, role FROM users WHERE id = ?').bind(id).first<{ twitch_login: string; role: string }>();
      if (!target) throw new HttpError(404, 'not_found', 'Uživatel neexistuje.');
      if (isSuperadmin(env, target)) throw new HttpError(403, 'forbidden', 'Superadminovi roli měnit nejde.');
      if ((next === 'admin' || target.role === 'admin') && !isSuperadmin(env, user)) {
        throw new HttpError(403, 'forbidden', 'Admina může jmenovat nebo sesadit jen superadmin.');
      }
      await db
        .prepare('UPDATE users SET role = ?, commentator = ? WHERE id = ?')
        .bind(next === 'admin' ? 'admin' : 'member', next === 'commentator' ? 1 : 0, id)
        .run();
      await logActivity(db, actor, 'user.role', 'user', id, { login: target.twitch_login, role: next });
      return json({ ok: true });
    }
    // Who may keep Queue scouting visible while live – only a superadmin (the coach) decides.
    if (!isSuperadmin(env, user)) throw new HttpError(403, 'forbidden', 'Streamování povoluje jen superadmin.');
    await db.prepare('UPDATE users SET can_stream = ? WHERE id = ?').bind(body.can_stream ? 1 : 0, id).run();
    await logActivity(db, actor, 'user.can_stream', 'user', id, { can_stream: !!body.can_stream });
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/users\/(\d+)$/)) && method === 'DELETE') {
    requireAdmin(user);
    const id = Number(m[1]);
    if (id === user.id) throw new HttpError(400, 'self', 'Sám sebe odebrat nemůžeš.');
    const target = await db.prepare('SELECT twitch_login, role FROM users WHERE id = ?').bind(id).first<{ twitch_login: string; role: string }>();
    if (target && isSuperadmin(env, target)) throw new HttpError(403, 'forbidden', 'Superadmina odebrat nejde.');
    if (target?.role === 'admin' && !isSuperadmin(env, user)) throw new HttpError(403, 'forbidden', 'Admina může odebrat jen superadmin.');
    await db.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
    await logActivity(db, actor, 'user.remove', 'user', id);
    return json({ ok: true });
  }

  // --- teams -------------------------------------------------------------
  if (path === '/api/teams') {
    if (method === 'GET') {
      const { results } = await db
        .prepare(
          `SELECT t.*, (SELECT COUNT(*) FROM players p WHERE p.team_id = t.id) AS player_count
             FROM teams t ORDER BY t.is_own_team DESC, t.name COLLATE NOCASE`,
        )
        .all();
      return json({ teams: results });
    }
    if (method === 'POST') {
      const fields = teamFields(await readBody(req), false);
      const id = await insert(db, 'teams', { ...fields, created_by: user.id });
      await logActivity(db, actor, 'team.create', 'team', id, { name: fields.name });
      return json({ id }, 201);
    }
  }
  if ((m = path.match(/^\/api\/teams\/(\d+)$/))) {
    const id = Number(m[1]);
    if (method === 'GET') {
      const team = await db.prepare('SELECT * FROM teams WHERE id = ?').bind(id).first();
      if (!team) throw new HttpError(404, 'not_found', 'Tým neexistuje.');
      const { results: players } = await db
        .prepare(
          `SELECT * FROM players WHERE team_id = ?
            ORDER BY CASE role WHEN 'TOP' THEN 1 WHEN 'JUNGLE' THEN 2 WHEN 'MID' THEN 3
                               WHEN 'ADC' THEN 4 WHEN 'SUPPORT' THEN 5 ELSE 6 END, nickname COLLATE NOCASE`,
        )
        .bind(id)
        .all();
      // Streamers Queue data of the players (linked, or the same nickname) and their coaching champion pools
      const [queue, pools] = await Promise.all([
        db
          .prepare(
            `SELECT key, nickname, rank, tier, wins, losses, games, elo, last_played, accounts, preferred_role, profile FROM queue_players
              WHERE key IN (SELECT COALESCE(queue_key, lower(nickname)) FROM players WHERE team_id = ?)`,
          )
          .bind(id)
          .all<Record<string, unknown>>()
          .catch(() => ({ results: [] as Record<string, unknown>[] })),
        db
          .prepare('SELECT player_id, champion, tier FROM champion_pool WHERE player_id IN (SELECT id FROM players WHERE team_id = ?)')
          .bind(id)
          .all(),
      ]);
      return json({
        team,
        players: players.map(parsePlayer),
        queue: queue.results.map((q) => ({ ...q, accounts: q.accounts ? JSON.parse(String(q.accounts)) : [] })),
        pools: pools.results,
      });
    }
    if (method === 'PUT') {
      const fields = teamFields(await readBody(req), true);
      await update(db, 'teams', id, fields);
      await logActivity(db, actor, 'team.update', 'team', id, fields);
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await db.prepare('DELETE FROM teams WHERE id = ?').bind(id).run();
      await logActivity(db, actor, 'team.delete', 'team', id);
      return json({ ok: true });
    }
  }

  // --- players -----------------------------------------------------------
  if ((m = path.match(/^\/api\/teams\/(\d+)\/players$/)) && method === 'POST') {
    const teamId = Number(m[1]);
    const team = await db.prepare('SELECT region FROM teams WHERE id = ?').bind(teamId).first<{ region: string }>();
    if (!team) throw new HttpError(404, 'not_found', 'Tým neexistuje.');
    const fields = playerFields(await readBody(req), false);
    const id = await insert(db, 'players', { region: team.region, ...fields, team_id: teamId });
    await logActivity(db, actor, 'player.create', 'player', id, { nickname: fields.nickname, team_id: teamId });
    await relinkDraftPlayers(env);
    // Pull the new player's VODs right away.
    if (fields.twitch_login) await syncTwitchVods(env, [String(fields.twitch_login)]).catch(() => {});
    return json({ id }, 201);
  }
  if ((m = path.match(/^\/api\/players\/(\d+)$/))) {
    const id = Number(m[1]);
    if (method === 'GET') {
      const player = await db.prepare('SELECT * FROM players WHERE id = ?').bind(id).first<Record<string, unknown>>();
      if (!player) throw new HttpError(404, 'not_found', 'Hráč neexistuje.');
      const [team, games, notes, vods] = await Promise.all([
        player.team_id ? db.prepare('SELECT id, name, tag, accent_color, logo_url, is_own_team FROM teams WHERE id = ?').bind(player.team_id).first() : null,
        playerGames(env, id),
        db.prepare(
          `SELECT n.*, u.display_name AS author_name FROM notes n LEFT JOIN users u ON u.id = n.author_user_id
            WHERE n.target_type = 'player' AND n.target_id = ? ORDER BY n.id DESC LIMIT 50`,
        ).bind(id).all(),
        db.prepare(
          `SELECT id, title, url, started_at, duration_s, thumbnail_url, scan_status FROM vods WHERE player_id = ? ORDER BY started_at DESC LIMIT 8`,
        ).bind(id).all(),
      ]);
      return json({ player: parsePlayer(player), team, stats: summarizeGames(games), games, notes: notes.results, vods: vods.results });
    }
    if (method === 'PUT') {
      const fields = playerFields(await readBody(req), true);
      await update(db, 'players', id, fields);
      await logActivity(db, actor, 'player.update', 'player', id, fields);
      await relinkDraftPlayers(env);
      if (fields.twitch_login) await syncTwitchVods(env, [String(fields.twitch_login)]).catch(() => {});
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await db.prepare('DELETE FROM players WHERE id = ?').bind(id).run();
      await logActivity(db, actor, 'player.delete', 'player', id);
      return json({ ok: true });
    }
  }

  // --- vods & channels ----------------------------------------------------
  if (path === '/api/vods' && method === 'GET') {
    const where: string[] = [];
    const params: (string | number)[] = [];
    const teamId = url.searchParams.get('team_id');
    const playerId = url.searchParams.get('player_id');
    const channel = url.searchParams.get('channel');
    if (teamId) (where.push('p.team_id = ?'), params.push(Number(teamId)));
    if (playerId) (where.push('v.player_id = ?'), params.push(Number(playerId)));
    if (channel) (where.push('v.channel_login = ?'), params.push(channel.toLowerCase()));
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 60, 1), 200);
    const { results } = await db
      .prepare(
        `SELECT v.*, p.nickname AS player_nickname, p.role AS player_role, p.team_id,
                (SELECT COUNT(*) FROM matches m WHERE m.vod_id = v.id) AS draft_count,
                (SELECT COUNT(*) FROM draft_frames f WHERE f.vod_id = v.id AND f.status = 'review') AS review_count,
                t.name AS team_name, t.accent_color AS team_color, c.label AS channel_label
           FROM vods v
           LEFT JOIN players p ON p.id = v.player_id
           LEFT JOIN teams t ON t.id = p.team_id
           LEFT JOIN channels c ON c.platform = v.platform AND lower(c.login) = v.channel_login
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY v.started_at DESC LIMIT ${limit}`,
      )
      .bind(...params)
      .all();
    return json({ vods: results });
  }

  if (path === '/api/vods/sync' && method === 'POST') {
    const body = await readBody(req);
    const login = normalizeChannel(body.login, 'twitch.tv');
    const result = await syncTwitchVods(env, login ? [login] : undefined);
    return json(result);
  }

  // Games without bans with frames kept from before them (banshots.ts) – read on the review page or by Claude.
  if (path === '/api/ban-shots' && method === 'GET') {
    return json({ games: await gamesMissingBans(env, 30) });
  }
  let bm: RegExpMatchArray | null;
  if ((bm = path.match(/^\/api\/ban-shots\/(\d+)\.jpg$/)) && method === 'GET') {
    const s = await getBanShot(env, Number(bm[1]));
    return new Response(new Uint8Array(s.image), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' } });
  }
  if ((bm = path.match(/^\/api\/matches\/(\d+)\/bans$/)) && method === 'POST') {
    const body = await readBody(req);
    const id = Number(bm[1]);
    const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
    const r = await resolveBans(env, id, arr(body.ally_bans), arr(body.enemy_bans), !!body.no_bans);
    await logActivity(db, actor, r.saved ? 'bans.save' : 'bans.none', 'match', id, r.saved ? { ally: r.ally, enemy: r.enemy } : { none: true });
    return json({ ok: true, ...r });
  }

  if (path === '/api/drafter/import' && method === 'POST') {
    const body = await readBody(req);
    const res = await importDrafterSeries(env, String(body.url ?? ''), body.data);
    await logActivity(db, actor, 'drafter.import', null, null, {
      series: res.series, games: res.games.length, updated: res.games.filter((g) => g.status === 'updated').map((g) => g.match_id),
    });
    return json(res);
  }

  if (path === '/api/live' && method === 'GET') {
    try {
      return json({ twitch: await getLiveChannels(env) });
    } catch (err) {
      console.error('live status failed', err);
      throw new HttpError(502, 'twitch_unavailable', 'Twitch teď neodpovídá.');
    }
  }

  if (path === '/api/channels') {
    if (method === 'GET') {
      const { results } = await db
        .prepare(
          `SELECT c.*, s.last_synced_at, s.last_error,
                  (SELECT COUNT(*) FROM vods v WHERE v.platform = c.platform AND v.channel_login = lower(c.login)) AS vod_count
             FROM channels c LEFT JOIN sync_state s ON s.key = c.platform || ':' || lower(c.login)
            ORDER BY c.label COLLATE NOCASE, c.login`,
        )
        .all();
      return json({ channels: results });
    }
    if (method === 'POST') {
      const body = await readBody(req);
      const platform = body.platform === 'kick' ? 'kick' : 'twitch';
      const login = normalizeChannel(body.login, platform === 'kick' ? 'kick.com' : 'twitch.tv');
      if (!login) throw new HttpError(400, 'invalid', 'Zadej kanál.');
      const label = str(body.label, 'Popisek', 80);
      const res = await db
        .prepare('INSERT INTO channels (platform, login, label) VALUES (?, ?, ?) ON CONFLICT(platform, login) DO NOTHING')
        .bind(platform, login, label)
        .run();
      if (!res.meta.changes) throw new HttpError(409, 'exists', 'Tenhle kanál už sledujeme.');
      await logActivity(db, actor, 'channel.add', 'channel', res.meta.last_row_id, { login, label });
      // Fetch its VODs right away so the user sees something.
      if (platform === 'twitch') await syncTwitchVods(env, [login]).catch(() => {});
      return json({ id: res.meta.last_row_id }, 201);
    }
  }
  if ((m = path.match(/^\/api\/channels\/(\d+)$/)) && method === 'DELETE') {
    const id = Number(m[1]);
    await db.prepare('DELETE FROM channels WHERE id = ?').bind(id).run();
    await logActivity(db, actor, 'channel.remove', 'channel', id);
    return json({ ok: true });
  }

  // --- drafts & reader frames ---------------------------------------------
  if (path === '/api/champions' && method === 'GET') {
    try {
      return json(await getChampionData(env), 200, { 'Cache-Control': 'private, max-age=3600' });
    } catch {
      throw new HttpError(502, 'ddragon_unavailable', 'Seznam championů teď není dostupný.');
    }
  }

  if (path === '/api/drafts' && method === 'GET') {
    const num = (k: string) => (url.searchParams.get(k) ? Number(url.searchParams.get(k)) : undefined);
    const drafts = await listDrafts(env, {
      teamId: num('team_id'),
      playerId: num('player_id'),
      vodId: num('vod_id'),
      limit: num('limit'),
    });
    return json({ drafts });
  }

  if (path === '/api/frames' && method === 'GET') {
    const status = url.searchParams.get('status') ?? 'review';
    const { results } = await db
      .prepare(
        `SELECT f.id, f.vod_id, f.ts_s, f.width, f.height, f.reading, f.confidence, f.status, f.match_id, f.note, f.created_at,
                v.url AS vod_url, v.title AS vod_title, v.channel_login
           FROM draft_frames f JOIN vods v ON v.id = f.vod_id
          WHERE f.status = ? ORDER BY f.created_at DESC LIMIT 100`,
      )
      .bind(status)
      .all();
    return json({ frames: results });
  }

  if ((m = path.match(/^\/api\/frames\/(\d+)\/image$/)) && method === 'GET') {
    const row = await db.prepare('SELECT image FROM draft_frames WHERE id = ?').bind(Number(m[1])).first<{ image: number[] }>();
    if (!row) throw new HttpError(404, 'not_found', 'Snímek neexistuje.');
    if (!row.image?.length) throw new HttpError(404, 'deleted', 'Screenshot se po kontrole draftu maže.');
    return new Response(new Uint8Array(row.image), {
      headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' },
    });
  }

  // --- Ke kontrole: frames the reader wasn't sure about (admins) ---------------------
  if (path === '/api/review' && method === 'GET') {
    requireAdmin(user);
    const { results } = await db
      .prepare(
        `SELECT f.id, f.vod_id, f.ts_s, f.reading, f.confidence, f.note, f.created_at,
                CASE WHEN length(f.image) > 0 THEN 1 ELSE 0 END AS has_image,
                CASE WHEN f.postgame_image IS NOT NULL THEN 1 ELSE 0 END AS has_postgame,
                v.url AS vod_url, v.title AS vod_title, v.started_at AS vod_started_at,
                p.id AS pov_player_id, p.nickname AS pov_player, t.id AS team_id, t.name AS team_name
           FROM draft_frames f JOIN vods v ON v.id = f.vod_id
           LEFT JOIN players p ON p.id = v.player_id LEFT JOIN teams t ON t.id = p.team_id
          WHERE f.status = 'review' ORDER BY v.started_at DESC, f.ts_s LIMIT 100`,
      )
      .all<Record<string, unknown>>();
    return json({
      frames: results.map((r) => {
        let reading = null;
        try { reading = r.reading ? JSON.parse(String(r.reading)) : null; } catch {}
        return { ...r, reading };
      }),
    });
  }
  if ((m = path.match(/^\/api\/review\/(\d+)\/save$/)) && method === 'POST') {
    requireAdmin(user);
    const id = Number(m[1]);
    const f = await db.prepare('SELECT vod_id, ts_s, status FROM draft_frames WHERE id = ?').bind(id).first<{ vod_id: number; ts_s: number; status: string }>();
    if (!f) throw new HttpError(404, 'not_found', 'Snímek neexistuje.');
    if (f.status !== 'review') throw new HttpError(409, 'done', 'Tenhle snímek už je vyřízený.');
    const body = await readBody(req);
    const draft = await validateDraft(env, { ...(body as unknown as DraftInput), vod_id: f.vod_id, ts_s: f.ts_s });
    if (!body.team_game_ok) {
      const tg = await teamGameCheck(env, draft);
      if (!tg.ok) {
        throw new HttpError(422, 'not_team_game',
          `Ze soupisky ${tg.team ?? 'týmu'} se na straně streamera poznalo jen ${tg.matched} z ${tg.need} hráčů (${tg.names.join(', ') || '–'}). Oprav jména, nebo zaškrtni „Je to týmová hra“.`);
      }
    }
    const matchId = await saveDraft(env, draft, actor);
    await db.prepare(`UPDATE draft_frames SET status = 'accepted', match_id = ? WHERE id = ?`).bind(matchId, id).run();
    await logActivity(db, actor, 'draft.create', 'match', matchId, { frame: id });
    return json({ ok: true, match_id: matchId });
  }
  if ((m = path.match(/^\/api\/review\/(\d+)\/discard$/)) && method === 'POST') {
    requireAdmin(user);
    const id = Number(m[1]);
    const body = await readBody(req);
    const reason = str(body.reason, 'Důvod', 300) || 'zahozeno ručně';
    const res = await db.prepare(`UPDATE draft_frames SET status = 'discarded', note = ? WHERE id = ? AND status = 'review'`).bind(reason, id).run();
    if (!res.meta.changes) throw new HttpError(404, 'not_found', 'Ve frontě takový snímek není.');
    await logActivity(db, actor, 'frame.discard', 'frame', id, { reason });
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/frames\/(\d+)\/postgame$/)) && method === 'GET') {
    const row = await db.prepare('SELECT postgame_image FROM draft_frames WHERE id = ?').bind(Number(m[1])).first<{ postgame_image: number[] | null }>();
    if (!row?.postgame_image?.length) throw new HttpError(404, 'not_found', 'Snímek tabulky po hře není.');
    return new Response(new Uint8Array(row.postgame_image), { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' } });
  }

  if ((m = path.match(/^\/api\/vods\/(\d+)\/rescan$/)) && method === 'POST') {
    const id = Number(m[1]);
    await db.prepare(`UPDATE vods SET scan_status = 'pending', scanned_at = NULL, force_scan = 1 WHERE id = ?`).bind(id).run();
    await logActivity(db, actor, 'vod.rescan', 'vod', id);
    return json({ ok: true });
  }

  // --- schedule (our matches) ------------------------------------------------
  if (path === '/api/schedule') {
    if (method === 'GET') {
      const teamId = url.searchParams.get('team_id');
      const kind = url.searchParams.get('kind') ?? undefined;
      return json({ matches: await listSchedule(env, { teamId: teamId ? Number(teamId) : undefined, kind }) });
    }
    if (method === 'POST') {
      const fields = await scheduleFields(db, await readBody(req), false);
      requireOpponent(fields);
      const id = await insert(db, 'schedule', { ...fields, created_by_kind: 'user', created_by: user.id });
      const [m] = await listSchedule(env, { id });
      await logActivity(db, actor, 'schedule.create', 'schedule', id, { name: opponentLabel(m), kind: m.kind });
      return json({ id }, 201);
    }
  }
  if ((m = path.match(/^\/api\/schedule\/(\d+)$/))) {
    const id = Number(m[1]);
    const [current] = await listSchedule(env, { id });
    if (!current) throw new HttpError(404, 'not_found', 'Zápas neexistuje.');
    if (method === 'PUT') {
      const fields = await scheduleFields(db, await readBody(req), true);
      requireOpponent({ ...current, ...fields });
      await update(db, 'schedule', id, fields);
      await logActivity(db, actor, 'schedule.update', 'schedule', id, { name: opponentLabel(current), kind: current.kind });
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await db.prepare('DELETE FROM schedule WHERE id = ?').bind(id).run();
      await logActivity(db, actor, 'schedule.delete', 'schedule', id, { name: opponentLabel(current), kind: current.kind });
      return json({ ok: true });
    }
  }

  // --- availability: who of our team has time when (Harmonogram → Kdo má čas) ----
  if (path === '/api/availability') {
    const DAY = /^\d{4}-\d{2}-\d{2}$/;
    if (method === 'GET') {
      const from = url.searchParams.get('from') ?? '', to = url.searchParams.get('to') ?? '';
      if (!DAY.test(from) || !DAY.test(to)) throw new HttpError(400, 'invalid', 'Chybí rozsah dnů.');
      const { results } = await db
        .prepare(
          `SELECT a.row_key, a.day, a.slots, a.updated_at, u.display_name AS updated_by_name
             FROM availability a LEFT JOIN users u ON u.id = a.updated_by WHERE a.day BETWEEN ? AND ?`,
        )
        .bind(from, to)
        .all();
      return json({ availability: results });
    }
    if (method === 'PUT') {
      const body = await readBody(req);
      const items = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
      const stmts = [];
      for (const it of items as Record<string, unknown>[]) {
        const rowKey = String(it?.row_key ?? ''), day = String(it?.day ?? ''), slots = String(it?.slots ?? '');
        if (!/^(TOP|JUNGLE|MID|ADC|SUPPORT|COACH|p:\d{1,9})$/.test(rowKey) || !DAY.test(day) || !/^[012]{48}$/.test(slots)) {
          throw new HttpError(400, 'invalid', 'Neplatná dostupnost.');
        }
        stmts.push(
          /[12]/.test(slots)
            ? db.prepare(
                `INSERT INTO availability (row_key, day, slots, updated_by, updated_at) VALUES (?, ?, ?, ?, datetime('now'))
                 ON CONFLICT(row_key, day) DO UPDATE SET slots = excluded.slots, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
              ).bind(rowKey, day, slots, user.id)
            : db.prepare('DELETE FROM availability WHERE row_key = ? AND day = ?').bind(rowKey, day),
        );
      }
      if (stmts.length) await db.batch(stmts);
      return json({ ok: true });
    }
  }

  // --- tournament (all teams: match days + play-off bracket) --------------------
  if (path === '/api/tournament') {
    if (method === 'GET') return json({ matches: await listTournament(env), slots: SLOTS });
    if (method === 'POST') {
      const fields = await tournamentFields(db, await readBody(req), false);
      await freeSlot(db, fields.bracket_slot, null);
      const id = await insert(db, 'tournament_matches', fields);
      const [t] = await listTournament(env, { id });
      await logActivity(db, actor, 'tournament.create', 'tournament', id, { name: tournamentLabel(t) });
      return json({ id }, 201);
    }
  }
  if ((m = path.match(/^\/api\/tournament\/(\d+)$/))) {
    const id = Number(m[1]);
    const [current] = await listTournament(env, { id });
    if (!current) throw new HttpError(404, 'not_found', 'Zápas neexistuje.');
    if (method === 'PUT') {
      const fields = await tournamentFields(db, await readBody(req), true);
      if ('bracket_slot' in fields) await freeSlot(db, fields.bracket_slot, id);
      await update(db, 'tournament_matches', id, fields);
      const [t] = await listTournament(env, { id });
      await logActivity(db, actor, 'tournament.update', 'tournament', id, { name: tournamentLabel(t) });
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await db.prepare('DELETE FROM tournament_matches WHERE id = ?').bind(id).run();
      await logActivity(db, actor, 'tournament.delete', 'tournament', id, { name: tournamentLabel(current) });
      return json({ ok: true });
    }
  }

  // --- coaching --------------------------------------------------------------
  if (path === '/api/runes' && method === 'GET') {
    try {
      return json(await getRuneData(env), 200, { 'Cache-Control': 'private, max-age=3600' });
    } catch {
      throw new HttpError(502, 'ddragon_unavailable', 'Seznam run teď není dostupný.');
    }
  }
  if (path === '/api/coaching' && method === 'GET') return json({ ...(await loadCoaching(env)), map_version: await mapVersion(env) });
  if (path === '/api/coaching/map-image') {
    if (method === 'GET') {
      const res = await getMapImage(env);
      if (!res) throw new HttpError(404, 'not_found', 'Vlastní obrázek mapy není nahraný.');
      return res;
    }
    if (method === 'PUT') return (await setMapImage(env, actor, await readBody(req)), json({ ok: true, map_version: await mapVersion(env) }));
    if (method === 'DELETE') return (await resetMapImage(env), json({ ok: true }));
  }
  if (path === '/api/coaching/folders' && method === 'POST') {
    return json({ id: await createFolder(env, actor, await readBody(req)) }, 201);
  }
  if ((m = path.match(/^\/api\/coaching\/folders\/(\d+)$/))) {
    if (method === 'PUT') return (await renameFolder(env, Number(m[1]), await readBody(req)), json({ ok: true }));
    if (method === 'DELETE') return (await deleteFolder(env, Number(m[1])), json({ ok: true }));
  }
  if (path === '/api/coaching/runes' && method === 'POST') {
    return json({ id: await saveRunePage(env, actor, await readBody(req)) }, 201);
  }
  if ((m = path.match(/^\/api\/coaching\/runes\/(\d+)$/))) {
    if (method === 'PUT') return json({ id: await saveRunePage(env, actor, await readBody(req), Number(m[1])) });
    if (method === 'DELETE') return (await deleteRunePage(env, Number(m[1])), json({ ok: true }));
  }
  // The coach's private identity scratchpad: superadmins only, everyone sees just their own.
  if (path === '/api/coaching/identities' || path.startsWith('/api/coaching/identities/')) {
    if (!isSuperadmin(env, user)) throw new HttpError(404, 'not_found', 'Nenalezeno.');
    if (path === '/api/coaching/identities') {
      if (method === 'GET') return json({ identities: await listIdentities(env, user.id) });
      if (method === 'POST') return json({ id: await saveIdentity(env, user.id, await readBody(req)) }, 201);
    }
    if ((m = path.match(/^\/api\/coaching\/identities\/(\d+)$/))) {
      if (method === 'PUT') return json({ id: await saveIdentity(env, user.id, await readBody(req), Number(m[1])) });
      if (method === 'DELETE') return (await deleteIdentity(env, user.id, Number(m[1])), json({ ok: true }));
    }
  }
  if ((m = path.match(/^\/api\/coaching\/pool\/(\d+)$/)) && method === 'PUT') {
    const body = await readBody(req);
    await savePool(env, actor, Number(m[1]), body.items);
    return json({ ok: true });
  }
  if (path === '/api/coaching/shots' && method === 'POST') {
    return json({ id: await createShot(env, actor, await readBody(req)) }, 201);
  }
  if ((m = path.match(/^\/api\/coaching\/shots\/(\d+)\/image$/)) && method === 'GET') {
    const img = await getShotImage(env, Number(m[1]));
    if (!img) throw new HttpError(404, 'not_found', 'Screenshot neexistuje.');
    // A screenshot never changes under the same id.
    return new Response(img.data, { headers: { 'Content-Type': img.mime, 'Cache-Control': 'private, max-age=31536000, immutable' } });
  }
  if ((m = path.match(/^\/api\/coaching\/shots\/(\d+)$/))) {
    if (method === 'PUT') return (await updateShot(env, Number(m[1]), await readBody(req)), json({ ok: true }));
    if (method === 'DELETE') return (await deleteShot(env, Number(m[1])), json({ ok: true }));
  }
  if (path === '/api/coaching/decks' && method === 'POST') {
    return json({ id: await createDeck(env, actor, await readBody(req)) }, 201);
  }
  if ((m = path.match(/^\/api\/coaching\/decks\/(\d+)\/images$/)) && method === 'POST') {
    return json({ id: await addDeckImage(env, Number(m[1]), await readBody(req)) }, 201);
  }
  if ((m = path.match(/^\/api\/coaching\/decks\/(\d+)$/))) {
    if (method === 'PUT') return (await updateDeck(env, Number(m[1]), await readBody(req)), json({ ok: true }));
    if (method === 'DELETE') return (await deleteDeck(env, Number(m[1])), json({ ok: true }));
  }
  if ((m = path.match(/^\/api\/coaching\/deck-images\/(\d+)$/)) && method === 'GET') {
    const img = await getDeckImage(env, Number(m[1]));
    if (!img) throw new HttpError(404, 'not_found', 'Obrázek neexistuje.');
    return new Response(img.data, { headers: { 'Content-Type': img.mime, 'Cache-Control': 'private, max-age=31536000, immutable' } });
  }
  if (path === '/api/coaching/maps' && method === 'POST') {
    return json({ id: await saveMap(env, actor, await readBody(req)) }, 201);
  }
  if ((m = path.match(/^\/api\/coaching\/maps\/(\d+)$/))) {
    if (method === 'PUT') return json({ id: await saveMap(env, actor, await readBody(req), Number(m[1])) });
    if (method === 'DELETE') return (await deleteMap(env, Number(m[1])), json({ ok: true }));
  }
  if (path === '/api/coaching/notes' && method === 'POST') {
    return json({ id: await saveNote(env, actor, await readBody(req)) }, 201);
  }
  if ((m = path.match(/^\/api\/coaching\/notes\/(\d+)$/))) {
    if (method === 'PUT') return json({ id: await saveNote(env, actor, await readBody(req), Number(m[1])) });
    if (method === 'DELETE') return (await deleteNote(env, Number(m[1])), json({ ok: true }));
  }

  // --- notes -------------------------------------------------------------
  if (path === '/api/notes' && method === 'POST') {
    const body = await readBody(req);
    const type = String(body.target_type);
    if (!['team', 'player', 'match'].includes(type)) throw new HttpError(400, 'invalid', 'Neplatný cíl poznámky.');
    const targetId = Number(body.target_id);
    const text = str(body.body, 'Poznámka', 5000);
    if (!text || !Number.isInteger(targetId)) throw new HttpError(400, 'invalid', 'Poznámka je prázdná.');
    const res = await db
      .prepare(`INSERT INTO notes (target_type, target_id, body, author_kind, author_user_id) VALUES (?, ?, ?, 'user', ?)`)
      .bind(type, targetId, text, user.id)
      .run();
    await logActivity(db, actor, 'note.add', type, targetId);
    return json({ id: res.meta.last_row_id }, 201);
  }
  if ((m = path.match(/^\/api\/notes\/(\d+)$/)) && method === 'DELETE') {
    await db.prepare('DELETE FROM notes WHERE id = ?').bind(Number(m[1])).run();
    return json({ ok: true });
  }

  // --- Streamers Queue scouting (admin only) -------------------------------
  const queue = await handleQueueApi(req, env, path, method, user, readBody);
  if (queue) return queue;

  // --- Plán koučování (superadmin only) -------------------------------------
  const boards = await handleDraftBoardsApi(req, env, path, method, user, readBody);
  if (boards) return boards;
  const plan = await handlePlanApi(req, env, path, method, user, readBody);
  if (plan) return plan;

  // --- activity ----------------------------------------------------------
  if (path === '/api/activity' && method === 'GET') {
    if (!isSuperadmin(env, user)) throw new HttpError(403, 'forbidden', 'Aktivitu vidí jen superadmin.');
    const { results } = await db
      .prepare(
        `SELECT a.*, u.display_name AS actor_name FROM activity_log a
           LEFT JOIN users u ON u.id = a.actor_user_id
          ORDER BY a.id DESC LIMIT 50`,
      )
      .all();
    return json({ activity: results });
  }

  throw new HttpError(404, 'not_found', 'Unknown endpoint');
}

// --- helpers ---------------------------------------------------------------

function requireAdmin(user: User): void {
  if (user.role !== 'admin') throw new HttpError(403, 'forbidden', 'Jen pro admina.');
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  assertBodySize(req, 6_000_000);
  try {
    const body = await req.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {}
  throw new HttpError(400, 'invalid_json', 'Neplatný JSON.');
}

type Row = Record<string, string | number | null>;

/** Trimmed string or null; throws if too long. */
function str(v: unknown, label: string, max: number): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (s.length > max) throw new HttpError(400, 'invalid', `${label}: max ${max} znaků.`);
  return s || null;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], label: string): T | null {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).toUpperCase() as T;
  if (!allowed.includes(s)) throw new HttpError(400, 'invalid', `${label}: neplatná hodnota.`);
  return s;
}

/** Accepts "name", "@name" or a full channel URL and returns the bare channel name. */
export function normalizeChannel(v: unknown, host: string): string | null {
  const s = str(v, 'Kanál', 200);
  if (!s) return null;
  let name = s.replace(/^@/, '');
  const i = name.toLowerCase().indexOf(host);
  if (i >= 0) name = name.slice(i + host.length).replace(/^\/+/, '').split(/[/?#]/)[0];
  if (!/^[A-Za-z0-9_.-]{1,50}$/.test(name)) throw new HttpError(400, 'invalid', `Neplatný kanál: ${s}`);
  return name.toLowerCase();
}

export function teamFields(body: Record<string, unknown>, partial: boolean): Row {
  const out: Row = {};
  const has = (k: string) => !partial || k in body;
  if (has('name')) {
    const name = str(body.name, 'Název', 80);
    if (!name) throw new HttpError(400, 'invalid', 'Název týmu je povinný.');
    out.name = name;
  }
  if (has('tag')) out.tag = str(body.tag, 'Tag', 10);
  if (has('logo_url')) {
    const u = str(body.logo_url, 'Logo URL', 500);
    if (u && !/^https:\/\//i.test(u)) throw new HttpError(400, 'invalid', 'Logo URL musí začínat https://');
    out.logo_url = u;
  }
  if (has('accent_color')) {
    const c = str(body.accent_color, 'Barva', 7);
    if (c && !/^#[0-9a-f]{6}$/i.test(c)) throw new HttpError(400, 'invalid', 'Barva musí být ve tvaru #rrggbb.');
    out.accent_color = c;
  }
  if (has('is_own_team')) out.is_own_team = body.is_own_team ? 1 : 0;
  if (has('tournament')) out.tournament = str(body.tournament, 'Turnaj', 100);
  if (has('region')) out.region = oneOf(body.region, REGIONS, 'Region') ?? 'EUNE';
  if (has('notes')) out.notes = str(body.notes, 'Poznámky', 5000);
  return out;
}

export function playerFields(body: Record<string, unknown>, partial: boolean): Row {
  const out: Row = {};
  const has = (k: string) => !partial || k in body;
  if (has('nickname')) {
    const n = str(body.nickname, 'Přezdívka', 60);
    if (!n) throw new HttpError(400, 'invalid', 'Přezdívka je povinná.');
    out.nickname = n;
  }
  if (has('role')) out.role = oneOf(body.role, ROLES, 'Role');
  if (has('riot_id')) {
    const r = str(body.riot_id, 'Riot ID', 60);
    if (r) {
      const [name, tag] = r.split('#');
      if (!name?.trim() || !tag?.trim()) throw new HttpError(400, 'invalid', 'Riot ID musí být ve tvaru Jméno#TAG.');
      out.riot_game_name = name.trim();
      out.riot_tag_line = tag.trim();
    } else {
      out.riot_game_name = null;
      out.riot_tag_line = null;
    }
    out.riot_puuid = null; // re-resolved on the next Riot sync
  }
  if ('region' in body) out.region = oneOf(body.region, REGIONS, 'Region') ?? 'EUNE';
  if (has('twitch_login')) out.twitch_login = normalizeChannel(body.twitch_login, 'twitch.tv');
  if (has('kick_slug')) out.kick_slug = normalizeChannel(body.kick_slug, 'kick.com');
  if ('is_captain' in body) out.is_captain = body.is_captain ? 1 : 0;
  if (has('tags')) {
    const tags = Array.isArray(body.tags) ? body.tags : String(body.tags ?? '').split(',');
    out.tags = JSON.stringify(
      tags
        .map((t) => String(t).trim())
        .filter(Boolean)
        .slice(0, 20)
        .map((t) => t.slice(0, 40)),
    );
  }
  if (has('notes')) out.notes = str(body.notes, 'Poznámky', 5000);
  if (has('alt_names')) {
    const list = (Array.isArray(body.alt_names) ? body.alt_names : String(body.alt_names ?? '').split(/[,\n]/))
      .map((n) => String(n).trim()).filter(Boolean).slice(0, 10).map((n) => n.slice(0, 60));
    out.alt_names = list.length ? JSON.stringify([...new Set(list)]) : null;
  }
  return out;
}

export function parsePlayer(p: Record<string, unknown>) {
  let tags: string[] = [];
  try {
    tags = JSON.parse(String(p.tags ?? '[]'));
  } catch {}
  const riot_id = p.riot_game_name && p.riot_tag_line ? `${p.riot_game_name}#${p.riot_tag_line}` : null;
  let alt_names: string[] = [];
  try {
    alt_names = JSON.parse(String(p.alt_names ?? '[]')) ?? [];
  } catch {}
  return { ...p, tags, riot_id, alt_names };
}

// Table/column names below come from our own code, never from user input.
export async function insert(db: D1Database, table: string, row: Row): Promise<number> {
  const cols = Object.keys(row);
  const res = await db
    .prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .bind(...cols.map((c) => row[c]))
    .run();
  return res.meta.last_row_id;
}

export async function update(db: D1Database, table: string, id: number, row: Row): Promise<void> {
  const cols = Object.keys(row);
  if (!cols.length) return;
  const res = await db
    .prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`)
    .bind(...cols.map((c) => row[c]), id)
    .run();
  if (!res.meta.changes) throw new HttpError(404, 'not_found', 'Záznam neexistuje.');
}

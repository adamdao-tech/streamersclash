// Database migrations. Applied automatically on the first request handled by
// each Worker instance (see ensureSchema in db.ts). Append new migrations to the
// end of the list; never edit one that has already been deployed.
//
// Statements are separated by ";" at line end, so don't put ";" inside string literals.

export const MIGRATIONS: string[] = [
  /* 1: initial schema */ `
CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  twitch_login  TEXT NOT NULL UNIQUE COLLATE NOCASE,
  twitch_id     TEXT UNIQUE,
  display_name  TEXT,
  avatar_url    TEXT,
  role          TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  added_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE teams (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  tag          TEXT,
  logo_url     TEXT,
  accent_color TEXT,
  is_own_team  INTEGER NOT NULL DEFAULT 0,
  tournament   TEXT,
  region       TEXT NOT NULL DEFAULT 'EUNE' CHECK (region IN ('EUNE', 'EUW')),
  notes        TEXT,
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE players (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id        INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  nickname       TEXT NOT NULL,
  role           TEXT CHECK (role IN ('TOP', 'JUNGLE', 'MID', 'ADC', 'SUPPORT', 'SUB')),
  riot_game_name TEXT,
  riot_tag_line  TEXT,
  riot_puuid     TEXT,
  region         TEXT NOT NULL DEFAULT 'EUNE' CHECK (region IN ('EUNE', 'EUW')),
  twitch_login   TEXT,
  kick_slug      TEXT,
  tags           TEXT NOT NULL DEFAULT '[]',
  notes          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_players_team ON players(team_id);

CREATE TABLE vods (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id     INTEGER REFERENCES players(id) ON DELETE CASCADE,
  platform      TEXT NOT NULL CHECK (platform IN ('twitch', 'kick', 'vodvod', 'other')),
  external_id   TEXT,
  url           TEXT NOT NULL,
  title         TEXT,
  started_at    TEXT,
  duration_s    INTEGER,
  thumbnail_url TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (platform, external_id)
);
CREATE INDEX idx_vods_player ON vods(player_id, started_at);

CREATE TABLE matches (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  played_at       TEXT,
  blue_team_id    INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  red_team_id     INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  winner_side     TEXT CHECK (winner_side IN ('BLUE', 'RED')),
  source          TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('riot', 'manual', 'vod')),
  riot_match_id   TEXT UNIQUE,
  vod_id          INTEGER REFERENCES vods(id) ON DELETE SET NULL,
  vod_timestamp_s INTEGER,
  patch           TEXT,
  notes           TEXT,
  created_by_kind TEXT NOT NULL DEFAULT 'user' CHECK (created_by_kind IN ('user', 'claude', 'sync')),
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE draft_actions (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id  INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq       INTEGER NOT NULL,
  side      TEXT NOT NULL CHECK (side IN ('BLUE', 'RED')),
  action    TEXT NOT NULL CHECK (action IN ('BAN', 'PICK')),
  champion  TEXT NOT NULL,
  player_id INTEGER REFERENCES players(id) ON DELETE SET NULL,
  role      TEXT,
  UNIQUE (match_id, seq)
);

CREATE TABLE player_games (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id         INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  riot_match_id     TEXT NOT NULL,
  played_at         TEXT,
  queue_id          INTEGER,
  champion          TEXT NOT NULL,
  role              TEXT,
  win               INTEGER,
  kills             INTEGER,
  deaths            INTEGER,
  assists           INTEGER,
  opponent_champion TEXT,
  opponent_name     TEXT,
  patch             TEXT,
  UNIQUE (player_id, riot_match_id)
);
CREATE INDEX idx_player_games_player ON player_games(player_id, played_at);

CREATE TABLE notes (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type    TEXT NOT NULL CHECK (target_type IN ('team', 'player', 'match')),
  target_id      INTEGER NOT NULL,
  body           TEXT NOT NULL,
  author_kind    TEXT NOT NULL DEFAULT 'user' CHECK (author_kind IN ('user', 'claude')),
  author_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_notes_target ON notes(target_type, target_id);

CREATE TABLE activity_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_kind    TEXT NOT NULL CHECK (actor_kind IN ('user', 'claude', 'sync')),
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action        TEXT NOT NULL,
  target_type   TEXT,
  target_id     INTEGER,
  details       TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_activity_created ON activity_log(created_at);
`,

  /* 2: VOD sync */ `
CREATE TABLE kv_cache (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE channels (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  platform   TEXT NOT NULL CHECK (platform IN ('twitch', 'kick')),
  login      TEXT NOT NULL,
  label      TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (platform, login)
);

CREATE TABLE sync_state (
  key            TEXT PRIMARY KEY,
  last_synced_at TEXT,
  last_error     TEXT
);

ALTER TABLE vods ADD COLUMN channel_login TEXT;
ALTER TABLE vods ADD COLUMN scan_status TEXT NOT NULL DEFAULT 'pending' CHECK (scan_status IN ('pending', 'scanning', 'done', 'skipped', 'failed'));
ALTER TABLE vods ADD COLUMN scanned_at TEXT;
CREATE INDEX idx_vods_channel ON vods(platform, channel_login, started_at);
CREATE INDEX idx_vods_scan ON vods(scan_status, started_at);
`,

  /* 3: draft reader + MCP OAuth */ `
DROP TABLE draft_actions;
CREATE TABLE draft_actions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id    INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  side        TEXT NOT NULL CHECK (side IN ('BLUE', 'RED', 'ALLY', 'ENEMY')),
  action      TEXT NOT NULL CHECK (action IN ('BAN', 'PICK')),
  slot        INTEGER,
  champion    TEXT NOT NULL,
  player_id   INTEGER REFERENCES players(id) ON DELETE SET NULL,
  player_name TEXT,
  role        TEXT,
  UNIQUE (match_id, seq)
);
CREATE INDEX idx_draft_actions_match ON draft_actions(match_id);
CREATE INDEX idx_draft_actions_player ON draft_actions(player_id);

ALTER TABLE matches ADD COLUMN pov_player_id INTEGER REFERENCES players(id) ON DELETE SET NULL;

CREATE TABLE draft_frames (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  vod_id      INTEGER NOT NULL REFERENCES vods(id) ON DELETE CASCADE,
  ts_s        INTEGER NOT NULL,
  image       BLOB NOT NULL,
  width       INTEGER,
  height      INTEGER,
  reading     TEXT,
  confidence  REAL,
  status      TEXT NOT NULL DEFAULT 'review' CHECK (status IN ('review', 'accepted', 'discarded')),
  match_id    INTEGER REFERENCES matches(id) ON DELETE SET NULL,
  note        TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (vod_id, ts_s)
);
CREATE INDEX idx_draft_frames_status ON draft_frames(status, created_at);

CREATE TABLE oauth_clients (
  client_id     TEXT PRIMARY KEY,
  client_name   TEXT,
  redirect_uris TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at     TEXT NOT NULL
);

CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id  TEXT NOT NULL,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_oauth_tokens_user ON oauth_tokens(user_id);
`,

  /* 4: game results from the post-game scoreboard */ `
ALTER TABLE matches ADD COLUMN result TEXT CHECK (result IN ('WIN', 'LOSS'));
ALTER TABLE matches ADD COLUMN game_type TEXT;
ALTER TABLE matches ADD COLUMN duration_s INTEGER;
ALTER TABLE matches ADD COLUMN postgame_ts INTEGER;
ALTER TABLE draft_actions ADD COLUMN kills INTEGER;
ALTER TABLE draft_actions ADD COLUMN deaths INTEGER;
ALTER TABLE draft_actions ADD COLUMN assists INTEGER;
ALTER TABLE draft_actions ADD COLUMN lane INTEGER;
ALTER TABLE draft_frames ADD COLUMN postgame_image BLOB;
`,

  /* 5: our match schedule (harmonogram) */ `
CREATE TABLE schedule (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  starts_at        TEXT NOT NULL,
  opponent_team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  opponent_name    TEXT,
  format           TEXT NOT NULL DEFAULT 'BO1' CHECK (format IN ('BO1', 'BO2', 'BO3', 'BO5')),
  stage            TEXT,
  location         TEXT,
  stream_url       TEXT,
  our_score        INTEGER,
  their_score      INTEGER,
  notes            TEXT,
  created_by_kind  TEXT NOT NULL DEFAULT 'user' CHECK (created_by_kind IN ('user', 'claude')),
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_schedule_starts ON schedule(starts_at);
`,

  /* 6: schedule event types (tournament match, scrim, other) */ `
ALTER TABLE schedule ADD COLUMN kind TEXT NOT NULL DEFAULT 'match' CHECK (kind IN ('match', 'scrim', 'other'));
ALTER TABLE schedule ADD COLUMN title TEXT;
`,

  /* 7: coaching - folders per player (or team-wide), rune pages, notes */ `
CREATE TABLE coaching_folders (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id  INTEGER REFERENCES players(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  sort       INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_coaching_folders_player ON coaching_folders(player_id);

CREATE TABLE coaching_runes (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id       INTEGER REFERENCES players(id) ON DELETE CASCADE,
  folder_id       INTEGER REFERENCES coaching_folders(id) ON DELETE CASCADE,
  title           TEXT,
  champion        TEXT,
  primary_style   INTEGER,
  secondary_style INTEGER,
  perks           TEXT NOT NULL DEFAULT '[]',
  shards          TEXT NOT NULL DEFAULT '[]',
  summoners       TEXT NOT NULL DEFAULT '[]',
  notes           TEXT,
  created_by_kind TEXT NOT NULL DEFAULT 'user' CHECK (created_by_kind IN ('user', 'claude')),
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_coaching_runes_player ON coaching_runes(player_id);
CREATE INDEX idx_coaching_runes_folder ON coaching_runes(folder_id);

CREATE TABLE coaching_notes (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id      INTEGER REFERENCES players(id) ON DELETE CASCADE,
  folder_id      INTEGER REFERENCES coaching_folders(id) ON DELETE CASCADE,
  title          TEXT,
  body           TEXT NOT NULL,
  pinned         INTEGER NOT NULL DEFAULT 0,
  author_kind    TEXT NOT NULL DEFAULT 'user' CHECK (author_kind IN ('user', 'claude')),
  author_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_coaching_notes_player ON coaching_notes(player_id);
CREATE INDEX idx_coaching_notes_folder ON coaching_notes(folder_id);
`,

  /* 8: coaching ward maps */ `
CREATE TABLE coaching_maps (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id       INTEGER REFERENCES players(id) ON DELETE CASCADE,
  folder_id       INTEGER REFERENCES coaching_folders(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  side            TEXT CHECK (side IN ('BLUE', 'RED')),
  markers         TEXT NOT NULL DEFAULT '[]',
  notes           TEXT,
  created_by_kind TEXT NOT NULL DEFAULT 'user' CHECK (created_by_kind IN ('user', 'claude')),
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_coaching_maps_player ON coaching_maps(player_id);
CREATE INDEX idx_coaching_maps_folder ON coaching_maps(folder_id);
`,

  /* 9: uploaded images (own map picture) and the single coaching board (Riftkit) */ `
CREATE TABLE app_assets (
  key        TEXT PRIMARY KEY,
  mime       TEXT NOT NULL,
  data       BLOB NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE coaching_board (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  markers    TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO coaching_board (id) VALUES (1);
`,

  /* 10: coaching screenshots; the Riftkit board was removed */ `
DROP TABLE coaching_board;

CREATE TABLE coaching_shots (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id       INTEGER REFERENCES players(id) ON DELETE CASCADE,
  folder_id       INTEGER REFERENCES coaching_folders(id) ON DELETE CASCADE,
  title           TEXT,
  notes           TEXT,
  mime            TEXT NOT NULL,
  width           INTEGER,
  height          INTEGER,
  size            INTEGER,
  data            BLOB NOT NULL,
  created_by_kind TEXT NOT NULL DEFAULT 'user' CHECK (created_by_kind IN ('user', 'claude')),
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_coaching_shots_player ON coaching_shots(player_id);
CREATE INDEX idx_coaching_shots_folder ON coaching_shots(folder_id);
`,

  /* 11: champion pool tier lists for our players */ `
CREATE TABLE champion_pool (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id  INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  champion   TEXT NOT NULL,
  tier       TEXT NOT NULL CHECK (tier IN ('S', 'A', 'B', 'C', 'L')),
  note       TEXT,
  sort       INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (player_id, champion)
);
CREATE INDEX idx_champion_pool_player ON champion_pool(player_id);
`,

  /* 12: schedule - "off" event type (volno, a free day) */ `
CREATE TABLE schedule_new (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  starts_at        TEXT NOT NULL,
  opponent_team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  opponent_name    TEXT,
  format           TEXT NOT NULL DEFAULT 'BO1' CHECK (format IN ('BO1', 'BO2', 'BO3', 'BO5')),
  stage            TEXT,
  location         TEXT,
  stream_url       TEXT,
  our_score        INTEGER,
  their_score      INTEGER,
  notes            TEXT,
  created_by_kind  TEXT NOT NULL DEFAULT 'user' CHECK (created_by_kind IN ('user', 'claude')),
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now')),
  kind             TEXT NOT NULL DEFAULT 'match' CHECK (kind IN ('match', 'scrim', 'other', 'off')),
  title            TEXT
);
INSERT INTO schedule_new (id, starts_at, opponent_team_id, opponent_name, format, stage, location, stream_url, our_score, their_score, notes, created_by_kind, created_by, created_at, updated_at, kind, title)
  SELECT id, starts_at, opponent_team_id, opponent_name, format, stage, location, stream_url, our_score, their_score, notes, created_by_kind, created_by, created_at, updated_at, kind, title FROM schedule;
DROP TABLE schedule;
ALTER TABLE schedule_new RENAME TO schedule;
CREATE INDEX idx_schedule_starts ON schedule(starts_at);
`,

  /* 13: presentations (slide decks) in coaching; slides are JSON, their pictures are stored separately */ `
CREATE TABLE coaching_decks (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  player_id       INTEGER REFERENCES players(id) ON DELETE CASCADE,
  folder_id       INTEGER REFERENCES coaching_folders(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  slides          TEXT NOT NULL DEFAULT '[]',
  created_by_kind TEXT NOT NULL DEFAULT 'user' CHECK (created_by_kind IN ('user', 'claude')),
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_coaching_decks_player ON coaching_decks(player_id);
CREATE INDEX idx_coaching_decks_folder ON coaching_decks(folder_id);

CREATE TABLE coaching_deck_images (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  deck_id    INTEGER NOT NULL REFERENCES coaching_decks(id) ON DELETE CASCADE,
  mime       TEXT NOT NULL,
  size       INTEGER,
  data       BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_coaching_deck_images_deck ON coaching_deck_images(deck_id);
`,

  /* 14: presentation theme (colours of all slides in a deck) */ `
ALTER TABLE coaching_decks ADD COLUMN theme TEXT NOT NULL DEFAULT 'sc';
`,

  /* 15: Streamers Queue scouting – leaderboard, stored ended lobbies, admins' notes/favourites/prices */ `
CREATE TABLE queue_players (
  key        TEXT PRIMARY KEY,
  nickname   TEXT NOT NULL,
  avatar     TEXT,
  profile    TEXT,
  rank       INTEGER,
  wins       INTEGER NOT NULL DEFAULT 0,
  losses     INTEGER NOT NULL DEFAULT 0,
  games      INTEGER NOT NULL DEFAULT 0,
  tier       TEXT,
  qualified  INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE queue_matches (
  uid        TEXT PRIMARY KEY,
  number     INTEGER,
  winner     TEXT CHECK (winner IN ('blue', 'red')),
  started_at TEXT,
  day        TEXT,
  time_from  TEXT,
  time_to    TEXT,
  blue       TEXT NOT NULL,
  red        TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_queue_matches_number ON queue_matches(number);

CREATE TABLE queue_scout (
  player_key TEXT PRIMARY KEY,
  fav_roles  TEXT NOT NULL DEFAULT '[]',
  price      REAL,
  note       TEXT,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE queue_meta (
  k TEXT PRIMARY KEY,
  v TEXT
);
`,

  /* 16: Queue scouting – players' Riot IDs (OP.GG) + team OP.GG lists seen in live lobbies (for suggestions) */ `
ALTER TABLE queue_scout ADD COLUMN riot_eune TEXT;
ALTER TABLE queue_scout ADD COLUMN riot_euw TEXT;

CREATE TABLE queue_opgg_seen (
  player_key TEXT NOT NULL,
  lobby_uid  TEXT NOT NULL,
  region     TEXT NOT NULL CHECK (region IN ('eune', 'euw')),
  candidates TEXT NOT NULL,
  seen_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (player_key, lobby_uid, region)
);
`,

  /* 17: Queue scouting – accounts (op.gg, LoL rank) and preferred role read from the player's Streamers Clash profile */ `
ALTER TABLE queue_players ADD COLUMN accounts TEXT;
ALTER TABLE queue_players ADD COLUMN preferred_role TEXT;
ALTER TABLE queue_players ADD COLUMN profile_checked_at TEXT;
CREATE INDEX idx_queue_players_profile ON queue_players(profile_checked_at);
`,

  /* 18: Queue scouting – why the last profile read failed (HTTP status, unreadable page), shown in the UI */ `
ALTER TABLE queue_players ADD COLUMN profile_error TEXT;
-- reads that failed before this column existed were stored like "no accounts": a successful read always
-- saves an accounts list (at least []), so a checked profile without one gets read again
UPDATE queue_players SET profile_checked_at = NULL WHERE accounts IS NULL AND profile_checked_at IS NOT NULL;
`,

  /* 19: who may keep Queue scouting visible while live on Twitch (superadmins always may) */ `
ALTER TABLE users ADD COLUMN can_stream INTEGER NOT NULL DEFAULT 0;
`,

  /* 20: Kick VODs (fetched by the reader on Dao's PC – Kick's API blocks requests from Cloudflare): direct HLS URL */ `
ALTER TABLE vods ADD COLUMN stream_url TEXT;
`,

  /* 21: a team player linked to a Streamers Queue player (W/L, rank, accounts on the team page) */ `
ALTER TABLE players ADD COLUMN queue_key TEXT;
CREATE INDEX idx_players_queue ON players(queue_key);
`,

  /* 22: Streamers Queue API (Candi) – Discord ID pairing, ELO, last game */ `
ALTER TABLE queue_players ADD COLUMN sq_id TEXT;
ALTER TABLE queue_players ADD COLUMN elo INTEGER;
ALTER TABLE queue_players ADD COLUMN last_played TEXT;
CREATE INDEX idx_queue_players_sq ON queue_players(sq_id);
CREATE INDEX idx_queue_matches_num ON queue_matches(number);
`,

  /* 23: draft screenshots are only needed until the draft is checked: an accepted or discarded frame drops its
         pictures (they were the bulk of the database, free D1 holds 500 MB) */ `
UPDATE draft_frames SET image = X'', postgame_image = NULL WHERE status != 'review' AND (length(image) > 0 OR postgame_image IS NOT NULL);
CREATE TRIGGER draft_frames_drop_images AFTER UPDATE OF status ON draft_frames WHEN NEW.status != 'review' BEGIN UPDATE draft_frames SET image = X'', postgame_image = NULL WHERE id = NEW.id; END;
`,

  /* 24: the whole tournament (all teams) – match days and the play-off bracket from streamersclash.cz/schedule,
         seeded with Streamers Clash 5 – Winter Mayhem; teams are assigned as they become known */ `
CREATE TABLE tournament_matches (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  sc_match_id  INTEGER UNIQUE,
  starts_at    TEXT NOT NULL,
  format       TEXT NOT NULL DEFAULT 'BO1' CHECK (format IN ('BO1', 'BO2', 'BO3', 'BO5')),
  stage        TEXT NOT NULL DEFAULT 'group' CHECK (stage IN ('group', 'playoff')),
  day_label    TEXT,
  group_name   TEXT,
  bracket_slot TEXT UNIQUE,
  team1_id     INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  team1_name   TEXT,
  team2_id     INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  team2_name   TEXT,
  score1       INTEGER,
  score2       INTEGER,
  notes        TEXT,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_tournament_starts ON tournament_matches(starts_at);
INSERT INTO tournament_matches (sc_match_id, starts_at, format, stage, day_label, bracket_slot) VALUES
  (373, '2026-11-27T16:00:00.000Z', 'BO1', 'group', '1. hrací den', NULL),
  (377, '2026-11-27T17:00:00.000Z', 'BO1', 'group', '1. hrací den', NULL),
  (374, '2026-11-27T18:00:00.000Z', 'BO1', 'group', '1. hrací den', NULL),
  (375, '2026-11-27T19:00:00.000Z', 'BO1', 'group', '1. hrací den', NULL),
  (376, '2026-11-27T20:00:00.000Z', 'BO1', 'group', '1. hrací den', NULL),
  (378, '2026-11-27T21:00:00.000Z', 'BO1', 'group', '1. hrací den', NULL),
  (379, '2026-11-28T16:00:00.000Z', 'BO1', 'group', '2. hrací den', NULL),
  (384, '2026-11-28T17:00:00.000Z', 'BO1', 'group', '2. hrací den', NULL),
  (380, '2026-11-28T18:00:00.000Z', 'BO1', 'group', '2. hrací den', NULL),
  (381, '2026-11-28T19:00:00.000Z', 'BO1', 'group', '2. hrací den', NULL),
  (382, '2026-11-28T20:00:00.000Z', 'BO1', 'group', '2. hrací den', NULL),
  (383, '2026-11-28T21:00:00.000Z', 'BO1', 'group', '2. hrací den', NULL),
  (385, '2026-11-30T16:00:00.000Z', 'BO1', 'group', '3. hrací den', NULL),
  (386, '2026-11-30T17:00:00.000Z', 'BO1', 'group', '3. hrací den', NULL),
  (387, '2026-11-30T18:00:00.000Z', 'BO1', 'group', '3. hrací den', NULL),
  (388, '2026-11-30T19:00:00.000Z', 'BO1', 'group', '3. hrací den', NULL),
  (389, '2026-11-30T20:00:00.000Z', 'BO1', 'group', '3. hrací den', NULL),
  (390, '2026-11-30T21:00:00.000Z', 'BO1', 'group', '3. hrací den', NULL),
  (391, '2026-12-01T16:00:00.000Z', 'BO1', 'group', '4. hrací den', NULL),
  (392, '2026-12-01T17:00:00.000Z', 'BO1', 'group', '4. hrací den', NULL),
  (393, '2026-12-01T18:00:00.000Z', 'BO1', 'group', '4. hrací den', NULL),
  (394, '2026-12-01T19:00:00.000Z', 'BO1', 'group', '4. hrací den', NULL),
  (395, '2026-12-01T20:00:00.000Z', 'BO1', 'group', '4. hrací den', NULL),
  (396, '2026-12-01T21:00:00.000Z', 'BO1', 'group', '4. hrací den', NULL),
  (397, '2026-12-02T16:00:00.000Z', 'BO1', 'group', '5. hrací den', NULL),
  (398, '2026-12-02T17:00:00.000Z', 'BO1', 'group', '5. hrací den', NULL),
  (399, '2026-12-02T18:00:00.000Z', 'BO1', 'group', '5. hrací den', NULL),
  (400, '2026-12-02T19:00:00.000Z', 'BO1', 'group', '5. hrací den', NULL),
  (401, '2026-12-02T20:00:00.000Z', 'BO1', 'group', '5. hrací den', NULL),
  (402, '2026-12-02T21:00:00.000Z', 'BO1', 'group', '5. hrací den', NULL),
  (403, '2026-12-05T17:00:00.000Z', 'BO3', 'playoff', '1. den play-off', NULL),
  (404, '2026-12-05T20:00:00.000Z', 'BO3', 'playoff', '1. den play-off', NULL),
  (405, '2026-12-06T17:00:00.000Z', 'BO3', 'playoff', '2. den play-off', NULL),
  (406, '2026-12-06T20:00:00.000Z', 'BO3', 'playoff', '2. den play-off', NULL),
  (407, '2026-12-07T16:00:00.000Z', 'BO3', 'playoff', '3. den play-off', NULL),
  (408, '2026-12-07T19:00:00.000Z', 'BO3', 'playoff', '3. den play-off', NULL),
  (409, '2026-12-07T22:00:00.000Z', 'BO3', 'playoff', '3. den play-off', NULL),
  (410, '2026-12-08T17:00:00.000Z', 'BO3', 'playoff', '4. den play-off', NULL),
  (411, '2026-12-08T20:00:00.000Z', 'BO3', 'playoff', '4. den play-off', NULL),
  (412, '2026-12-12T11:00:00.000Z', 'BO3', 'playoff', 'Finálový den', 'F2'),
  (413, '2026-12-12T15:00:00.000Z', 'BO5', 'playoff', 'Finálový den', 'GF');
`,

  /* 25: Queue scouting – the position a player is sold on, from the organizer's price Excel */ `
ALTER TABLE queue_scout ADD COLUMN draft_role TEXT;
`,

  /* 26: saved variants of the draft budget (which players, at what price) */ `
CREATE TABLE draft_variants (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL UNIQUE,
  data       TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`,

  /* 27: Queue scouting – captains from the price Excel (shown separately, can't be bought in the draft) */ `
ALTER TABLE queue_scout ADD COLUMN is_captain INTEGER NOT NULL DEFAULT 0;
`,

  /* 28: draft variants belong to the admin who saved them: two people can use the same name */ `
CREATE TABLE draft_variants_new (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  name       TEXT NOT NULL,
  data       TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, name)
);
INSERT INTO draft_variants_new (id, user_id, name, data, updated_at) SELECT id, updated_by, name, data, updated_at FROM draft_variants;
DROP TABLE draft_variants;
ALTER TABLE draft_variants_new RENAME TO draft_variants;
`,

  /* 29: Queue scouting – players we don't want (big red cross in scouting and in the essence calculator) */ `
ALTER TABLE queue_scout ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0;
`,

  /* 30: Harmonogram – when our players have time (one row per position / sub / coach, 48 half-hours per day) */ `
CREATE TABLE availability (
  row_key    TEXT NOT NULL,
  day        TEXT NOT NULL,
  slots      TEXT NOT NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (row_key, day)
);
`,

  /* 31: Plán koučování – the coach's (superadmin's) private strategic plan: tabs with a goal, items to tick off */ `
CREATE TABLE coach_plan_tabs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  goal       TEXT,
  deadline   TEXT,
  sort       INTEGER NOT NULL DEFAULT 0,
  archived   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE coach_plan_items (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  tab_id          INTEGER NOT NULL REFERENCES coach_plan_tabs(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  details         TEXT,
  player_id       INTEGER REFERENCES players(id) ON DELETE SET NULL,
  priority        INTEGER NOT NULL DEFAULT 2,
  focus           INTEGER NOT NULL DEFAULT 0,
  due_date        TEXT,
  done_at         TEXT,
  done_note       TEXT,
  sort            INTEGER NOT NULL DEFAULT 0,
  created_by_kind TEXT NOT NULL DEFAULT 'user',
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_coach_plan_items_tab ON coach_plan_items(tab_id, sort);
`,

  /* 32: Výpočet essence – player who left the tournament (e.g. Toxar): hidden from the calculator and the simulation,
         kept in the database (an Excel re-import won't bring him back), can be returned */ `
ALTER TABLE queue_scout ADD COLUMN gone INTEGER NOT NULL DEFAULT 0;
`,

  /* 33: Twitch/Kick channel from the player's Streamers Clash profile – filled in when he's added to a team */ `
ALTER TABLE queue_players ADD COLUMN socials TEXT;
`,

  /* 34: Draft – admins' prepared drafts for different situations (picks, bans, notes), shared by all admins */ `
CREATE TABLE draft_boards (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT NOT NULL,
  folder           TEXT,
  our_side         TEXT NOT NULL DEFAULT 'BLUE' CHECK (our_side IN ('BLUE', 'RED')),
  opponent_team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  data             TEXT NOT NULL,
  notes            TEXT,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_by_kind  TEXT NOT NULL DEFAULT 'user',
  updated_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_draft_boards_folder ON draft_boards(folder, updated_at);
`,

  /* 35: team captain – the reader reads captains' VODs first and skips teammates' VODs their games already cover */ `
ALTER TABLE players ADD COLUMN is_captain INTEGER NOT NULL DEFAULT 0;
`,

  /* 36: Komentátor – read-only user who sees only the opposing teams (role stays 'member', this flag limits him) */ `
ALTER TABLE users ADD COLUMN commentator INTEGER NOT NULL DEFAULT 0;
`,

  /* 37: duplicates of one game (a post-game screen left on stream for minutes was saved every ~90 s):
         same ten champions and the same length → keep the first */ `
DELETE FROM matches WHERE id IN (
  SELECT s.id FROM (
    SELECT m.id, m.duration_s, (SELECT group_concat(champion, '|') FROM (SELECT champion FROM draft_actions a WHERE a.match_id = m.id AND a.action = 'PICK' ORDER BY champion)) AS champs
      FROM matches m WHERE m.duration_s IS NOT NULL
  ) s JOIN (
    SELECT m.id, m.duration_s, (SELECT group_concat(champion, '|') FROM (SELECT champion FROM draft_actions a WHERE a.match_id = m.id AND a.action = 'PICK' ORDER BY champion)) AS champs
      FROM matches m WHERE m.duration_s IS NOT NULL
  ) t ON t.champs = s.champs AND t.id < s.id AND ABS(t.duration_s - s.duration_s) <= 3
);
`,

  /* 38: other accounts of a player (names in game, e.g. a smurf used in scrims) – games on them count for him */ `
ALTER TABLE players ADD COLUMN alt_names TEXT;
`,

  /* 39: each user's own look of the web (theme picker in the top bar); NULL = the default navy + gold */ `
ALTER TABLE users ADD COLUMN theme TEXT;
`,

  /* 40: a VOD queued again by hand is read even when teammates' VODs cover its time (their POV may lack
         what this one shows, e.g. the drafter.lol page with the bans) */ `
ALTER TABLE vods ADD COLUMN force_scan INTEGER NOT NULL DEFAULT 0;
`,

  /* 41: frames from just before a game without bans (blind-pick customs drafted on drafter.lol and the like) –
         Claude reads the bans from them; bans_checked = looked at by hand (bans saved, or none visible) */ `
CREATE TABLE ban_shots (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id   INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  vod_id     INTEGER NOT NULL REFERENCES vods(id) ON DELETE CASCADE,
  ts_s       INTEGER NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'frame' CHECK (kind IN ('frame', 'sheet')),
  image      BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (match_id, kind, ts_s)
);
CREATE INDEX idx_ban_shots_match ON ban_shots(match_id);
ALTER TABLE matches ADD COLUMN bans_checked INTEGER NOT NULL DEFAULT 0;
`,

  /* 42: team identities (herní plány) built from the champion pools on the coaching page – picks per role
         (first = main, the rest alternatives), styles, win condition, how we play, prio bans */ `
CREATE TABLE team_identities (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,
  styles          TEXT NOT NULL DEFAULT '[]',
  win_condition   TEXT,
  plan            TEXT,
  avoid           TEXT,
  picks           TEXT NOT NULL DEFAULT '{}',
  bans            TEXT NOT NULL DEFAULT '[]',
  sort            INTEGER NOT NULL DEFAULT 0,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_by_kind TEXT NOT NULL DEFAULT 'user',
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
`,

  /* 43: the identity tab is the coach's private scratchpad instead: only its owner (a superadmin) sees it,
         champions are clicked freely and aren't tied to players */ `
DROP TABLE IF EXISTS team_identities;
CREATE TABLE private_identities (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  champions     TEXT NOT NULL DEFAULT '[]',
  note          TEXT,
  sort          INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_private_identities_owner ON private_identities(owner_user_id);
`,

  /* 44: users a superadmin added quietly – only superadmins see them on the Uživatelé page, admins don't */ `
ALTER TABLE users ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
`,
];

#!/usr/bin/env node
// =====================================================================
// supabase/schema.sql と既存 DB 向け migration を PGlite（WASM の Postgres）で確かめる
// =====================================================================
//
// Supabase のプロジェクトが無くても、RLS・トリガー・DB 関数を役割ごとに検査できる。
//
// 実行方法（PGlite はリポジトリに入れない。OS の一時フォルダに入れて、そこから実行する）:
//
//   mkdir <一時フォルダ> && cd <一時フォルダ>
//   npm init -y && npm i @electric-sql/pglite
//   node <リポジトリ>/supabase/tests/verify-rls.pglite.mjs
//
// 何も付けずに実行すると、次の 3 つを行う:
//   1. 整合: schema.sql と migration の共有ブロックが同じか、できあがる DB が同じか
//   2. [新規 DB] schema.sql だけで作った DB を、役割ごと（anon・viewer・会場担当・admin）に検査
//   3. [既存 DB] 初版スキーマ＋旧 migration 全部＋新 migration で作った DB を、同じ内容で検査
//
// オプション:
//   --baseline new       修正前の schema.sql（git の 3078d3f）で作った DB を検査する（穴の再現。失敗するのが正しい）
//   --baseline existing  初版スキーマ＋旧 migration だけで作った DB を検査する（修正前の既存 DB の再現）
//   --schema <file>      検査対象のスキーマを差し替える
//   --sabotage <name>    スキーマを流した後でわざと 1 か所壊してから検査する（検査が効くことの確認）
//   --self-test          全部の「壊し方」を順に試し、どれも検査で検出されることを確かめる
//   --no-parity          既存 DB を使う検査（git から旧スキーマを取り出す）を省く
//   --quiet              成功した検査を表示しない
//
// 終了コード: 0 = 全部成功 / 1 = 失敗あり / 2 = 実行できなかった
//
// Supabase 固有のものは最小限のスタブで代用している（下の SUPABASE_STUB）:
//   ロール anon / authenticated / service_role、auth.users、auth.uid()、auth.role()、
//   public スキーマの既定権限（テーブル・関数を anon にも GRANT する Supabase の既定）、
//   Realtime の publication。
// 実際の Supabase（PostgREST・Auth・Realtime）そのものは動かしていない。

import { createRequire } from 'node:module'
import { readFileSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..', '..')
const SCHEMA_PATH = join(REPO, 'supabase', 'schema.sql')
const MIGRATIONS_DIR = join(REPO, 'supabase', 'migrations')
const NEW_MIGRATION = '20261126120000_review_2026_11_fixes.sql'
const INITIAL_SCHEMA_REV = '3ff5e72' // 初版スキーマ（最初の migration より前）
const BASELINE_REV = '3078d3f' // レビュー時点の main（修正前）
const SHARED_BEGIN = '-- >>> BEGIN SHARED BLOCK review-2026-11'
const SHARED_END = '-- <<< END SHARED BLOCK review-2026-11'

// ---------------------------------------------------------------------
// 引数
// ---------------------------------------------------------------------
const argv = process.argv.slice(2)
const opt = { schema: null, baseline: null, sabotage: null, selfTest: false, parity: true, quiet: false }
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--schema') opt.schema = resolve(argv[++i])
  else if (a === '--baseline') opt.baseline = argv[++i]
  else if (a === '--sabotage') opt.sabotage = argv[++i]
  else if (a === '--self-test') opt.selfTest = true
  else if (a === '--no-parity') opt.parity = false
  else if (a === '--quiet') opt.quiet = true
  else {
    console.error(`不明な引数: ${a}`)
    process.exit(2)
  }
}

// ---------------------------------------------------------------------
// PGlite の読み込み（実行したフォルダの node_modules から）
// ---------------------------------------------------------------------
let PGlite, uuid_ossp
try {
  const requireFromCwd = createRequire(pathToFileURL(join(process.cwd(), 'noop.js')).href)
  const distDir = dirname(requireFromCwd.resolve('@electric-sql/pglite'))
  ;({ PGlite } = await import(pathToFileURL(join(distDir, 'index.js')).href))
  ;({ uuid_ossp } = await import(pathToFileURL(join(distDir, 'contrib', 'uuid_ossp.js')).href))
} catch (e) {
  console.error('PGlite を読み込めませんでした。一時フォルダで `npm i @electric-sql/pglite` してから、そのフォルダで実行してください。')
  console.error(String(e?.message ?? e))
  process.exit(2)
}

// ---------------------------------------------------------------------
// Supabase の代用品（最小限）
// ---------------------------------------------------------------------
const SUPABASE_STUB = `
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE service_role NOLOGIN BYPASSRLS;

-- Supabase は public スキーマのテーブル・シーケンス・関数を API ロールに既定で GRANT する（歯止めは RLS だけ）
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;

CREATE SCHEMA auth;
CREATE TABLE auth.users (
  id uuid PRIMARY KEY,
  email text UNIQUE,
  raw_user_meta_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('request.jwt.claim.role', true), '') $$;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

CREATE PUBLICATION supabase_realtime;
`

// わざと壊す方法（--sabotage / --self-test）。修正の要点を 1 つずつ外す。
const SABOTAGES = {
  'profile-guard': {
    label: 'profiles の権限列を守るトリガーを外す（R-01）',
    sql: 'DROP TRIGGER guard_profile_update ON profiles;',
  },
  'public-staff': {
    label: 'staff（連絡先）を誰でも読めるポリシーに戻す（R-02）',
    sql: 'CREATE POLICY "Public read access" ON staff FOR SELECT USING (true);',
  },
  'leagues-no-rls': {
    label: 'leagues の RLS を無効にする（R-03）',
    sql: 'ALTER TABLE leagues DISABLE ROW LEVEL SECURITY;',
  },
  'standings-trigger': {
    label: '結果更新で順位表を計算し直すトリガーを外す（R-04）',
    sql: 'DROP TRIGGER matches_refresh_standings_upd ON matches;',
  },
  'standings-unique': {
    label: 'standings の一意インデックスを外す（R-05）',
    sql: 'DROP INDEX standings_tournament_team_key;',
  },
  'staff-direct-update': {
    label: '会場担当が試合テーブルを直接更新できるポリシーに戻す（独立レビュー 中1）',
    sql: 'CREATE POLICY "Venue staff can update matches" ON matches FOR UPDATE USING (can_edit_match(venue_id)) WITH CHECK (can_edit_match(venue_id));',
  },
  'match-guard': {
    label: '会場担当が変えられる列を絞るトリガーを外す（R-12）',
    sql: 'DROP TRIGGER guard_match_update ON matches;',
  },
  'standings-all-stages': {
    label: '順位計算から「予選の試合だけ」の条件を外す（R-06）',
    // スキーマにある関数定義から該当の 1 行を抜いて、作り直す
    sql: (schemaSql) => {
      const begin = schemaSql.indexOf('CREATE OR REPLACE FUNCTION recalculate_standings_internal(')
      const end = schemaSql.indexOf('$$ LANGUAGE plpgsql', begin)
      const endOfStatement = schemaSql.indexOf(';', end)
      const def = schemaSql.slice(begin, endOfStatement + 1)
      const line = /^[ \t]*AND m\.stage = 'preliminary'[ \t]*$/m
      if (begin < 0 || !line.test(def)) throw new Error('壊し方 standings-all-stages: 関数定義の該当行が見つからない')
      return def.replace(line, '')
    },
  },
}

function sabotageSql(name, schemaSql) {
  const s = SABOTAGES[name].sql
  return typeof s === 'function' ? s(schemaSql) : s
}

// ---------------------------------------------------------------------
// 小道具
// ---------------------------------------------------------------------
const U = {
  admin: '00000000-0000-0000-0000-00000000000a',
  staff1: '00000000-0000-0000-0000-00000000000b', // 会場 201 の担当
  staff2: '00000000-0000-0000-0000-00000000000c', // 会場 202 の担当
  viewer: '00000000-0000-0000-0000-00000000000d',
  exAdmin: '00000000-0000-0000-0000-00000000000e', // 無効化された管理者
  newcomer: '00000000-0000-0000-0000-00000000000f', // 検査の途中で作る新規ユーザー
}
const ANON = { role: 'anon' }
const asUser = (uid) => ({ role: 'authenticated', uid })

function git(args) {
  return execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
}

function readSql(path) {
  return readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
}

async function newDb() {
  const db = new PGlite({ extensions: { uuid_ossp } })
  await db.exec(SUPABASE_STUB)
  return db
}

/** 指定の役割になりきって fn を実行する（PostgREST が JWT から役割を切り替えるのと同じ形） */
async function as(db, who, fn) {
  await db.exec(
    `SELECT set_config('request.jwt.claim.sub', '${who.uid ?? ''}', false);
     SELECT set_config('request.jwt.claim.role', '${who.role}', false);
     SET ROLE ${who.role};`
  )
  try {
    return await fn()
  } finally {
    await db.exec(
      `RESET ROLE;
       SELECT set_config('request.jwt.claim.sub', '', false);
       SELECT set_config('request.jwt.claim.role', '', false);`
    )
  }
}

/** 1 文を実行し、成功/失敗を値で返す（例外にしない） */
async function attempt(db, sql, params = []) {
  try {
    const r = await db.query(sql, params)
    return { ok: true, rows: r.rows, affected: r.affectedRows ?? 0 }
  } catch (e) {
    return { ok: false, rows: [], affected: 0, code: e?.code ?? '', message: String(e?.message ?? e) }
  }
}

/** 書き込みが「通らなかった」か（エラー、または RLS で 0 行） */
const blocked = (r) => !r.ok || (r.affected === 0 && r.rows.length === 0)
const describe = (r) => (r.ok ? `成功（${r.rows.length} 行 / 影響 ${r.affected} 行）` : `エラー ${r.code}: ${r.message}`)

async function rows(db, sql, params = []) {
  return (await db.query(sql, params)).rows
}
async function one(db, sql, params = []) {
  return (await rows(db, sql, params))[0]
}

// ---------------------------------------------------------------------
// 検査データ（修正前のスキーマにも流せる列だけを使う）
// ---------------------------------------------------------------------
const SEED = `
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('${U.admin}',   'admin@example.test',   '{"username":"kanri","display_name":"管理者"}'),
  ('${U.staff1}',  'staff1@example.test',  '{"username":"kaijo1","display_name":"会場担当1"}'),
  ('${U.staff2}',  'staff2@example.test',  '{"username":"kaijo2","display_name":"会場担当2"}'),
  ('${U.viewer}',  'viewer@example.test',  '{"username":"etsuran","display_name":"閲覧者"}'),
  ('${U.exAdmin}', 'exadmin@example.test', '{"username":"moto","display_name":"元管理者"}');

-- 大会 2: 1リーグ制（今大会の形式）
INSERT INTO tournaments (id, name, year, start_date, end_date, use_group_system)
VALUES (2, '検証用リーグ', 2026, '2026-03-20', '2026-03-22', false);
INSERT INTO venues (id, tournament_id, name) VALUES (201, 2, '会場1'), (202, 2, '会場2');
INSERT INTO teams (id, tournament_id, name, team_type) VALUES
  (2001, 2, 'L1', 'local'), (2002, 2, 'L2', 'invited'), (2003, 2, 'L3', 'invited'), (2004, 2, 'L4', 'invited');
INSERT INTO players (id, team_id, number, name, name_kana, grade) VALUES
  (1, 2001, 9, '選手A', 'せんしゅえー', 2), (2, 2002, 10, '選手B', 'せんしゅびー', 3);
INSERT INTO matches (id, tournament_id, venue_id, home_team_id, away_team_id, match_date, match_time, match_order, stage, is_b_match) VALUES
  (1, 2, 201, 2001, 2002, '2026-03-20', '09:00', 1, 'preliminary', false),
  (2, 2, 202, 2003, 2004, '2026-03-20', '09:00', 1, 'preliminary', false),
  (3, 2, 201, 2001, 2003, '2026-03-20', '10:05', 2, 'preliminary', true),
  (4, 2, 202, 2002, 2004, '2026-03-20', '10:05', 2, 'preliminary', false),
  (5, 2, 201, 2001, 2002, '2026-03-22', '09:00', 1, 'semifinal', false),
  (6, 2, 202, 2003, 2004, '2026-03-22', '09:00', 1, 'training', false),
  (7, 2, 201, NULL, NULL, '2026-03-22', '13:00', 2, 'final', false);

-- 大会 1: グループ制（schema.sql の初期データでグループ A〜D がある）
INSERT INTO venues (id, tournament_id, name) VALUES (101, 1, 'グループ会場');
INSERT INTO teams (id, tournament_id, name, group_id) VALUES
  (1001, 1, 'A1', 'A'), (1002, 1, 'A2', 'A'), (1003, 1, 'A3', 'A'), (1004, 1, 'B1', 'B'), (1005, 1, 'B2', 'B');
INSERT INTO matches (id, tournament_id, group_id, venue_id, home_team_id, away_team_id, match_date, match_time, match_order, stage) VALUES
  (11, 1, 'A', 101, 1001, 1002, '2025-08-01', '09:00', 1, 'preliminary'),
  (12, 1, 'A', 101, 1002, 1003, '2025-08-01', '10:00', 2, 'preliminary'),
  (13, 1, 'B', 101, 1004, 1005, '2025-08-01', '11:00', 3, 'preliminary'),
  (14, 1, NULL, 101, 1001, 1004, '2025-08-03', '09:00', 1, 'semifinal');

-- 連絡先など、公開してはいけないデータ
INSERT INTO staff (id, team_id, role, name, phone, email) VALUES (1, 2001, '監督', '監督A', '090-0000-0000', 'kantoku@example.test');
INSERT INTO sender_settings (tournament_id, sender_name, contact) VALUES (2, '発信者', '048-111-1111');
INSERT INTO exclusion_pairs (tournament_id, group_id, team1_id, team2_id) VALUES (1, 'A', 1001, 1002);
INSERT INTO outstanding_players (tournament_id, player_name, award_type) VALUES (2, '最優秀A', 'mvp');
INSERT INTO leagues (id, tournament_id, name) VALUES (1, 2, '県1部');
INSERT INTO regions (id, tournament_id, name) VALUES (1, 2, '埼玉');
INSERT INTO venue_assignments (tournament_id, venue_id, team_id, match_day, slot_order) VALUES (2, 201, 2001, 1, 1);

-- 役割（handle_new_user が viewer で作った profiles を、管理者の作業として書き換える）
UPDATE profiles SET role = 'admin' WHERE id = '${U.admin}';
UPDATE profiles SET role = 'venue_staff', venue_id = 201 WHERE id = '${U.staff1}';
UPDATE profiles SET role = 'venue_staff', venue_id = 202 WHERE id = '${U.staff2}';
UPDATE profiles SET role = 'admin', is_active = false WHERE id = '${U.exAdmin}';

-- 明示 ID で入れた分だけシーケンスを進める（進めないと、後の INSERT が RLS ではなく主キー重複で
-- 失敗してしまい、「書けないこと」の検査が甘くなる）
SELECT setval(pg_get_serial_sequence(t, 'id'), 100000)
  FROM unnest(ARRAY['tournaments', 'venues', 'teams', 'players', 'matches', 'goals', 'standings', 'staff',
                    'report_recipients', 'sender_settings', 'venue_staff', 'exclusion_pairs',
                    'outstanding_players', 'leagues', 'regions', 'venue_assignments']) AS t
 WHERE to_regclass('public.' || t) IS NOT NULL;
`

// テーブルがあるときだけ入れるデータ。
// report_recipients / venue_staff は schema.sql にだけ定義があり、旧 migration には無い
// （＝初版スキーマと旧 migration だけで育てた DB には存在しない）。
const SEED_OPTIONAL = [
  {
    table: 'report_recipients',
    sql: `INSERT INTO report_recipients (id, tournament_id, name, email, fax) VALUES (1, 2, '県協会', 'kyokai@example.test', '048-000-0000')`,
  },
  { table: 'venue_staff', sql: `INSERT INTO venue_staff (venue_id, user_id) VALUES (201, '${U.staff1}')` },
]

async function tableExists(db, table) {
  return (await db.query(`SELECT to_regclass('public.' || $1) IS NOT NULL AS ok`, [table])).rows[0].ok
}

async function seed(db) {
  await db.exec(SEED)
  for (const o of SEED_OPTIONAL) {
    if (await tableExists(db, o.table)) await db.exec(o.sql)
  }
}

// ---------------------------------------------------------------------
// DB の中身（カタログ）を比べるための写し
// ---------------------------------------------------------------------
async function snapshot(db) {
  const q = async (sql) => (await db.query(sql)).rows
  return {
    policies: await q(`
      SELECT tablename || ' / ' || policyname AS key,
             cmd || ' roles=' || array_to_string(roles, ',') || ' using=' || COALESCE(qual, '-') || ' check=' || COALESCE(with_check, '-') AS val
        FROM pg_policies WHERE schemaname = 'public' ORDER BY 1`),
    rls: await q(`
      SELECT c.relname AS key, c.relrowsecurity::text AS val
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`),
    functions: await q(`
      SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS key,
             md5(pg_get_functiondef(p.oid)) || ' acl=' || COALESCE(array_to_string(p.proacl::text[], ','), 'default') AS val
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prokind = 'f'
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
       ORDER BY 1`),
    triggers: await q(`
      SELECT n.nspname || '.' || c.relname || ' / ' || t.tgname AS key, pg_get_triggerdef(t.oid) AS val
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE NOT t.tgisinternal AND n.nspname IN ('public', 'auth') ORDER BY 1`),
    columns: await q(`
      SELECT table_name || '.' || column_name AS key, is_nullable AS val
        FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1`),
    // ここから下は「参考」（食い違っても失敗にしない。列の型・既定値・索引名は経緯で揺れる）
    columnTypes: await q(`
      SELECT table_name || '.' || column_name AS key,
             data_type || COALESCE('(' || character_maximum_length || ')', '') || ' default=' || COALESCE(column_default, '-') AS val
        FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1`),
    indexes: await q(`
      SELECT tablename || ' / ' || indexname AS key, indexdef AS val
        FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`),
  }
}

function diffSnapshots(a, b, parts) {
  const out = []
  for (const part of parts) {
    const ma = new Map(a[part].map((r) => [r.key, r.val]))
    const mb = new Map(b[part].map((r) => [r.key, r.val]))
    for (const [k, v] of ma) {
      if (!mb.has(k)) out.push(`[${part}] 左にだけある: ${k}`)
      else if (mb.get(k) !== v) out.push(`[${part}] 内容が違う: ${k}\n      左: ${v}\n      右: ${mb.get(k)}`)
    }
    for (const k of mb.keys()) if (!ma.has(k)) out.push(`[${part}] 右にだけある: ${k}`)
  }
  return out
}

// ---------------------------------------------------------------------
// 検査の記録
// ---------------------------------------------------------------------
function makeRecorder(quiet) {
  const results = []
  return {
    results,
    async check(name, fn) {
      let ok = false
      let detail = ''
      try {
        const r = await fn()
        if (r === true) ok = true
        else if (typeof r === 'string') detail = r
        else detail = '条件を満たさない'
      } catch (e) {
        detail = `検査中に例外: ${e?.code ? e.code + ' ' : ''}${String(e?.message ?? e)}`
      }
      results.push({ name, ok, detail })
      if (!quiet || !ok) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n        → ${detail}`}`)
    },
    skip(name, reason) {
      results.push({ name, ok: true, skipped: true, detail: reason })
      console.log(`SKIP  ${name}（${reason}）`)
    },
  }
}

// ---------------------------------------------------------------------
// 役割ごとの検査（DB 1 つに対して上から順に実行する。順番に意味がある）
// ---------------------------------------------------------------------
async function runSuite(db, rec, tag = '') {
  const check = (name, fn) => rec.check(`${tag}${name}`, fn)
  const present = new Set((await rows(db, `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`)).map((r) => r.tablename))
  const existing = (tables) => tables.filter((t) => present.has(t))
  const standings = (tid) =>
    rows(db, `SELECT team_id, group_id, rank, played, won, drawn, lost, goals_for, goals_against, goal_difference, points, overall_rank, rank_reason
                FROM standings WHERE tournament_id = $1 ORDER BY team_id`, [tid])
  const standingOf = async (tid, teamId) => (await standings(tid)).find((s) => s.team_id === teamId)
  const saveResult = (matchId, result, goals = null, expected = null) =>
    attempt(db, `SELECT * FROM save_match_result($1, $2::jsonb, $3::jsonb, $4::timestamptz)`, [
      matchId,
      JSON.stringify(result),
      goals === null ? null : JSON.stringify(goals),
      expected,
    ])
  const score = (h1, h2, a1, a2, extra = {}) => ({
    home_score_half1: h1, home_score_half2: h2, away_score_half1: a1, away_score_half2: a2, ...extra,
  })

  // ===== スキーマ =====
  await check('スキーマ: フロントエンドが読み書きする列がそろっている [R-08]', async () => {
    const need = [
      'goals.jersey_number', 'goals.assist_player_id', 'goals.assist_player_name', 'goals.assist_jersey_number',
      'venues.is_mixed_use', 'venues.finals_match_count', 'venues.ground_name', 'venues.ground_name_day2',
      'matches.match_duration_minutes', 'matches.is_b_match', 'matches.match_day',
      'tournaments.avoid_local_vs_local', 'tournaments.avoid_same_region', 'tournaments.avoid_same_league',
      'tournaments.avoid_consecutive', 'tournaments.warn_daily_game_limit', 'tournaments.warn_total_game_limit',
      'tournaments.use_group_system', 'tournaments.qualification_rule', 'tournaments.bracket_method',
      'teams.region', 'teams.league_id', 'standings.overall_rank', 'standings.rank_reason',
    ]
    const have = new Set((await rows(db, `SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public'`)).map((r) => r.c))
    const missing = need.filter((c) => !have.has(c))
    return missing.length === 0 || `無い列: ${missing.join(', ')}`
  })

  await check('スキーマ: トリガー関数・SECURITY DEFINER 関数はすべて search_path を固定している [独立レビュー 軽5]', async () => {
    const r = await rows(db, `
      SELECT p.proname
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prokind = 'f'
         AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
         AND (p.prosecdef OR p.prorettype = 'trigger'::regtype)
         AND NOT EXISTS (SELECT 1 FROM unnest(COALESCE(p.proconfig, '{}'::text[])) AS c WHERE c LIKE 'search_path=%')
       ORDER BY 1`)
    return r.length === 0 || `search_path が固定されていない関数: ${r.map((x) => x.proname).join(', ')}`
  })

  await check('スキーマ: 日程置換の関数は、対象の試合を行ロックしてから「結果入力済み」を数える [独立レビュー 軽3]', async () => {
    // 同時実行は PGlite（接続 1 本）では試せないので、関数の定義の順序だけを確かめる
    for (const fn of ['replace_preliminary_schedule', 'replace_stage_matches']) {
      const def = (await one(db, `SELECT pg_get_functiondef(p.oid) AS d FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = $1`, [fn]))?.d
      if (!def) return `${fn} が無い`
      const lock = def.search(/FROM matches[\s\S]{0,200}?FOR UPDATE/)
      const count = def.indexOf('count_matches_with_results(')
      if (lock < 0) return `${fn}: 試合の行ロック（FOR UPDATE）が無い`
      if (!(lock < count)) return `${fn}: 行ロックより先に件数を数えている`
    }
    return true
  })

  // ===== 未ログイン（anon）=====
  await check('anon: 公開ページが使うテーブルは読める（大会・チーム・試合・会場・順位表・得点）', async () =>
    as(db, ANON, async () => {
      for (const t of ['tournaments', 'teams', 'matches', 'venues', 'groups', 'standings', 'goals', 'leagues', 'regions']) {
        const r = await attempt(db, `SELECT count(*)::int AS n FROM ${t}`)
        if (!r.ok) return `${t} が読めない: ${describe(r)}`
      }
      const n = (await one(db, `SELECT count(*)::int AS n FROM matches`)).n
      return n > 0 || `matches が 0 行`
    }))

  for (const [table, what] of [
    ['staff', '監督等の電話・メール'],
    ['report_recipients', '報告書送付先のメール・FAX'],
    ['sender_settings', '発信者の連絡先'],
    ['venue_staff', '会場担当の割り当て'],
    ['profiles', '全アカウントのメール・役割'],
    ['players', '選手の氏名・ふりがな・学年'],
    ['exclusion_pairs', '対戦除外ペア'],
  ]) {
    if (!present.has(table)) {
      rec.skip(`${tag}anon: ${table}（${what}）は 1 行も読めない`, 'この DB にはテーブルが無い')
      continue
    }
    await check(`anon: ${table}（${what}）は 1 行も読めない [R-02${table === 'players' ? '/R-32' : ''}]`, async () =>
      as(db, ANON, async () => {
        const r = await attempt(db, `SELECT * FROM ${table}`)
        return blocked(r) || `読めてしまう: ${r.rows.length} 行`
      }))
  }

  await check('anon: leagues / regions に追加・変更・削除できない [R-03]', async () => {
    const tries = await as(db, ANON, async () => [
      await attempt(db, `INSERT INTO leagues (tournament_id, name) VALUES (2, 'いたずら') RETURNING id`),
      await attempt(db, `UPDATE leagues SET name = '改ざん' WHERE id = 1 RETURNING id`),
      await attempt(db, `DELETE FROM leagues WHERE id = 1 RETURNING id`),
      await attempt(db, `INSERT INTO regions (tournament_id, name) VALUES (2, 'いたずら') RETURNING id`),
      await attempt(db, `DELETE FROM regions WHERE id = 1 RETURNING id`),
    ])
    const leaked = tries.filter((r) => !blocked(r))
    if (leaked.length) return `通ってしまった操作が ${leaked.length} 件: ${leaked.map(describe).join(' / ')}`
    const left = await one(db, `SELECT (SELECT count(*) FROM leagues)::int AS l, (SELECT count(*) FROM regions)::int AS r, (SELECT name FROM leagues WHERE id = 1) AS name`)
    return (left.l === 1 && left.r === 1 && left.name === '県1部') || `データが変わっている: ${JSON.stringify(left)}`
  })

  await check('anon: 試合・得点・順位表・チーム・大会を書き換えられない', async () => {
    const tries = await as(db, ANON, async () => [
      await attempt(db, `UPDATE matches SET home_score_total = 9 WHERE id = 1 RETURNING id`),
      await attempt(db, `DELETE FROM matches WHERE id = 1 RETURNING id`),
      await attempt(db, `INSERT INTO goals (match_id, team_id, player_name, minute, half) VALUES (1, 2001, 'x', 1, 1) RETURNING id`),
      await attempt(db, `INSERT INTO standings (tournament_id, team_id, points) VALUES (2, 2001, 99) RETURNING id`),
      await attempt(db, `UPDATE teams SET name = '改ざん' WHERE id = 2001 RETURNING id`),
      await attempt(db, `UPDATE tournaments SET name = '改ざん' WHERE id = 2 RETURNING id`),
      await attempt(db, `UPDATE profiles SET role = 'admin' WHERE id = '${U.viewer}' RETURNING id`),
    ])
    const leaked = tries.filter((r) => !blocked(r))
    return leaked.length === 0 || `通ってしまった操作が ${leaked.length} 件: ${leaked.map(describe).join(' / ')}`
  })

  await check('anon: 画面用の DB 関数を実行できない', async () => {
    const tries = await as(db, ANON, async () => [
      await saveResult(1, score(1, 0, 0, 0)),
      await attempt(db, `SELECT reset_match_result(1)`),
      await attempt(db, `SELECT replace_preliminary_schedule(2, '[]'::jsonb)`),
      await attempt(db, `SELECT replace_stage_matches(2, ARRAY['training'], '[]'::jsonb)`),
      await attempt(db, `SELECT recalculate_standings(2)`),
      await attempt(db, `SELECT recalculate_standings_internal(2)`),
    ])
    const leaked = tries.filter((r) => r.ok)
    if (leaked.length) return `実行できてしまった関数が ${leaked.length} 件`
    const notDenied = tries.filter((r) => r.code !== '42501')
    return notDenied.length === 0 || `権限エラー（42501）以外で失敗: ${notDenied.map(describe).join(' / ')}`
  })

  // ===== 閲覧者（viewer）=====
  await check('viewer: 自分の profile だけ読める（他人のメール・役割は読めない） [R-02]', async () =>
    as(db, asUser(U.viewer), async () => {
      const r = await rows(db, `SELECT id FROM profiles`)
      return (r.length === 1 && r[0].id === U.viewer) || `読めた行: ${r.length}`
    }))

  await check('viewer: 発信元設定・優秀選手・リーグ・地域を書けない [R-11]', async () => {
    const tries = await as(db, asUser(U.viewer), async () => [
      await attempt(db, `UPDATE sender_settings SET contact = '改ざん' WHERE tournament_id = 2 RETURNING id`),
      await attempt(db, `INSERT INTO sender_settings (tournament_id, sender_name) VALUES (1, 'x') RETURNING id`),
      await attempt(db, `DELETE FROM outstanding_players WHERE tournament_id = 2 RETURNING id`),
      await attempt(db, `INSERT INTO outstanding_players (tournament_id, player_name, award_type) VALUES (2, 'x', 'outstanding') RETURNING id`),
      await attempt(db, `INSERT INTO leagues (tournament_id, name) VALUES (2, 'x') RETURNING id`),
      await attempt(db, `INSERT INTO regions (tournament_id, name) VALUES (2, 'x') RETURNING id`),
    ])
    const leaked = tries.filter((r) => !blocked(r))
    return leaked.length === 0 || `通ってしまった操作が ${leaked.length} 件: ${leaked.map(describe).join(' / ')}`
  })

  await check('viewer: 自分の role を admin に変えられない [R-01]', async () => {
    const r = await as(db, asUser(U.viewer), () => attempt(db, `UPDATE profiles SET role = 'admin' WHERE id = '${U.viewer}' RETURNING id`))
    const now = (await one(db, `SELECT role FROM profiles WHERE id = '${U.viewer}'`)).role
    if (now !== 'viewer') return `role が ${now} になった（${describe(r)}）`
    return blocked(r) || `UPDATE が通った: ${describe(r)}`
  })

  await check('viewer: 自分の venue_id / is_active も変えられない [R-01]', async () => {
    const tries = await as(db, asUser(U.viewer), async () => [
      await attempt(db, `UPDATE profiles SET venue_id = 201 WHERE id = '${U.viewer}' RETURNING id`),
      await attempt(db, `UPDATE profiles SET is_active = false WHERE id = '${U.viewer}' RETURNING id`),
    ])
    const p = await one(db, `SELECT venue_id, is_active FROM profiles WHERE id = '${U.viewer}'`)
    return (tries.every(blocked) && p.venue_id === null && p.is_active === true) || `変更が通った: ${JSON.stringify(p)}`
  })

  await check('viewer: 自分の表示名は変えられる（権限に関わらない列）', async () => {
    const r = await as(db, asUser(U.viewer), () => attempt(db, `UPDATE profiles SET display_name = '閲覧者（改）' WHERE id = '${U.viewer}' RETURNING id`))
    return (r.ok && r.rows.length === 1) || describe(r)
  })

  await check('viewer: 他人の profile は変えられない', async () => {
    const r = await as(db, asUser(U.viewer), () => attempt(db, `UPDATE profiles SET display_name = 'x' WHERE id = '${U.admin}' RETURNING id`))
    return blocked(r) || describe(r)
  })

  await check('viewer: 連絡先（staff・送付先・発信元）と選手名簿は読めない [R-02/R-32]', async () =>
    as(db, asUser(U.viewer), async () => {
      for (const t of existing(['staff', 'report_recipients', 'sender_settings', 'venue_staff', 'players'])) {
        const r = await attempt(db, `SELECT * FROM ${t}`)
        if (!blocked(r)) return `${t} が読めてしまう: ${r.rows.length} 行`
      }
      return true
    }))

  await check('viewer: 試合結果を保存できない（関数経由・直接更新とも）', async () => {
    const tries = await as(db, asUser(U.viewer), async () => [
      await saveResult(1, score(1, 0, 0, 0)),
      await attempt(db, `UPDATE matches SET home_score_total = 9, status = 'completed' WHERE id = 1 RETURNING id`),
      await attempt(db, `SELECT recalculate_standings(2)`),
    ])
    const m = await one(db, `SELECT status::text, home_score_total FROM matches WHERE id = 1`)
    return (tries.every(blocked) && m.status === 'scheduled' && m.home_score_total === null) || `試合が変わった: ${JSON.stringify(m)}`
  })

  // ===== 会場担当（venue_staff）=====
  await check('会場担当: 担当会場の結果を保存すると、同じ処理の中で順位表が更新される [R-04]', async () => {
    const goals = [
      { team_id: 2001, player_id: 1, player_name: '選手A', jersey_number: 9, minute: 10, half: 1 },
      { team_id: 2001, player_id: null, player_name: '選手C', jersey_number: null, minute: 40, half: 2, assist_player_name: '選手A' },
      { team_id: 2002, player_id: 2, player_name: '選手B', jersey_number: 10, minute: 45, half: 2 },
    ]
    const r = await as(db, asUser(U.staff1), () => saveResult(1, score(1, 1, 0, 1), goals))
    if (!r.ok) return describe(r)
    const m = await one(db, `SELECT status::text, result::text, home_score_total, away_score_total, entered_by, entered_at IS NOT NULL AS stamped FROM matches WHERE id = 1`)
    if (!(m.status === 'completed' && m.result === 'home_win' && m.home_score_total === 2 && m.away_score_total === 1)) return `試合: ${JSON.stringify(m)}`
    if (!(m.entered_by === U.staff1 && m.stamped)) return `入力者・時刻が記録されていない: ${JSON.stringify(m)}`
    const g = (await one(db, `SELECT count(*)::int AS n, count(jersey_number)::int AS j FROM goals WHERE match_id = 1`))
    if (!(g.n === 3 && g.j === 2)) return `得点者: ${JSON.stringify(g)}`
    const s1 = await standingOf(2, 2001)
    const s2 = await standingOf(2, 2002)
    if (!s1 || !s2) return '順位表に行が無い（更新されていない）'
    return (s1.played === 1 && s1.won === 1 && s1.points === 3 && s1.goals_for === 2 && s1.goal_difference === 1 && s1.rank === 1 &&
            s2.played === 1 && s2.lost === 1 && s2.points === 0 && s2.goal_difference === -1) ||
      `順位表: ${JSON.stringify([s1, s2])}`
  })

  await check('会場担当: 順位表を直接は書けない（計算は DB が行う）', async () => {
    const tries = await as(db, asUser(U.staff1), async () => [
      await attempt(db, `UPDATE standings SET points = 99 WHERE tournament_id = 2 RETURNING id`),
      await attempt(db, `DELETE FROM standings WHERE tournament_id = 2 RETURNING id`),
      await attempt(db, `INSERT INTO standings (tournament_id, team_id, points) VALUES (2, 2001, 99) RETURNING id`),
    ])
    return tries.every(blocked) || tries.map(describe).join(' / ')
  })

  await check('会場担当: 準決勝の PK 戦スコアが保存される（同点 1-1、PK 4-3） [R-07]', async () => {
    const r = await as(db, asUser(U.staff1), () =>
      saveResult(5, score(1, 0, 0, 1, { has_penalty_shootout: true, home_pk: 4, away_pk: 3 }), []))
    if (!r.ok) return describe(r)
    const m = await one(db, `SELECT result::text, has_penalty_shootout, home_pk, away_pk, status::text FROM matches WHERE id = 5`)
    return (m.result === 'draw' && m.has_penalty_shootout === true && m.home_pk === 4 && m.away_pk === 3 && m.status === 'completed') || JSON.stringify(m)
  })

  await check('会場担当: PK の誤入力は拒否され、何も変わらない（同点でないのに PK／PK が同数） [R-07]', async () => {
    const before = await one(db, `SELECT home_pk, away_pk, home_score_total FROM matches WHERE id = 5`)
    const tries = await as(db, asUser(U.staff1), async () => [
      await saveResult(5, score(2, 0, 0, 1, { has_penalty_shootout: true, home_pk: 4, away_pk: 3 })),
      await saveResult(5, score(1, 0, 0, 1, { has_penalty_shootout: true, home_pk: 3, away_pk: 3 })),
      await saveResult(5, score(1, 0, 0, 1, { has_penalty_shootout: true })),
      await saveResult(5, score(-1, 0, 0, 1)),
    ])
    const after = await one(db, `SELECT home_pk, away_pk, home_score_total FROM matches WHERE id = 5`)
    if (tries.some((t) => t.ok)) return `保存できてしまった: ${tries.map(describe).join(' / ')}`
    return JSON.stringify(before) === JSON.stringify(after) || `試合が変わった: ${JSON.stringify(after)}`
  })

  await check('会場担当: 担当外の会場の結果は保存できない（関数経由・直接更新とも） [F-A3]', async () => {
    const tries = await as(db, asUser(U.staff1), async () => [
      await saveResult(2, score(3, 0, 0, 0)),
      await attempt(db, `UPDATE matches SET home_score_total = 3, status = 'completed' WHERE id = 2 RETURNING id`),
      await attempt(db, `SELECT reset_match_result(2)`),
      await attempt(db, `INSERT INTO goals (match_id, team_id, player_name, minute, half) VALUES (2, 2003, 'x', 1, 1) RETURNING id`),
    ])
    const m = await one(db, `SELECT status::text FROM matches WHERE id = 2`)
    return (tries.every(blocked) && m.status === 'scheduled') || `${tries.map(describe).join(' / ')} / 試合: ${JSON.stringify(m)}`
  })

  await check('会場担当: 担当会場でも対戦カード・日時・ステージ・B戦フラグ・承認は変えられない [R-12]', async () => {
    const tries = await as(db, asUser(U.staff1), async () => [
      await attempt(db, `UPDATE matches SET home_team_id = 2003 WHERE id = 1 RETURNING id`),
      await attempt(db, `UPDATE matches SET match_time = '15:00' WHERE id = 1 RETURNING id`),
      await attempt(db, `UPDATE matches SET stage = 'training' WHERE id = 1 RETURNING id`),
      await attempt(db, `UPDATE matches SET is_b_match = true WHERE id = 1 RETURNING id`),
      await attempt(db, `UPDATE matches SET approval_status = 'approved' WHERE id = 1 RETURNING id`),
      await attempt(db, `UPDATE matches SET venue_id = 202 WHERE id = 1 RETURNING id`),
    ])
    const leaked = tries.filter((r) => !blocked(r))
    return leaked.length === 0 || `通ってしまった変更が ${leaked.length} 件`
  })

  await check('会場担当: 試合・得点者のテーブルを直接は書けない（書き込みは DB 関数だけ。関数の検査を素通りさせない） [独立レビュー 中1]', async () => {
    const before = JSON.stringify(await one(db, `SELECT home_score_total, away_score_total, result::text, has_penalty_shootout, entered_by, (SELECT count(*) FROM goals WHERE match_id = 1)::int AS goals FROM matches WHERE id = 1`))
    const tries = await as(db, asUser(U.staff1), async () => [
      // スコアと食い違う勝敗
      await attempt(db, `UPDATE matches SET status = 'completed', home_score_total = 0, away_score_total = 5, result = 'home_win' WHERE id = 1 RETURNING id`),
      // 同点でないのに PK（しかも同数）
      await attempt(db, `UPDATE matches SET has_penalty_shootout = true, home_pk = 3, away_pk = 3 WHERE id = 1 RETURNING id`),
      // 入力者の書き換え
      await attempt(db, `UPDATE matches SET entered_by = '${U.admin}' WHERE id = 1 RETURNING id`),
      // スコア空欄のまま完了
      await attempt(db, `UPDATE matches SET status = 'completed', home_score_total = NULL, away_score_total = NULL, result = NULL WHERE id = 1 RETURNING id`),
      // この試合に出ていないチームの得点者／出ているチームの得点者（どちらも直接は不可）
      await attempt(db, `INSERT INTO goals (match_id, team_id, player_name, minute, half) VALUES (1, 2003, '別チーム', 1, 1) RETURNING id`),
      await attempt(db, `INSERT INTO goals (match_id, team_id, player_name, minute, half) VALUES (1, 2001, '直接', 1, 1) RETURNING id`),
      await attempt(db, `UPDATE goals SET player_name = '改ざん' WHERE match_id = 1 RETURNING id`),
      await attempt(db, `DELETE FROM goals WHERE match_id = 1 RETURNING id`),
    ])
    const leaked = tries.filter((r) => !blocked(r))
    if (leaked.length) return `通ってしまった直接書き込みが ${leaked.length} 件: ${leaked.map(describe).join(' / ')}`
    const after = JSON.stringify(await one(db, `SELECT home_score_total, away_score_total, result::text, has_penalty_shootout, entered_by, (SELECT count(*) FROM goals WHERE match_id = 1)::int AS goals FROM matches WHERE id = 1`))
    return before === after || `データが変わった: ${before} → ${after}`
  })

  await check('二重の歯止め: 仮に会場担当の直接更新ポリシーが戻っても、結果以外の列（対戦カード等）は変えられない [R-12]', async () => {
    // トランザクションの中で一時的に直接更新ポリシーを作り、guard_match_update トリガーだけで止まることを確かめて、取り消す
    await db.exec('BEGIN')
    try {
      await db.exec(`
        CREATE POLICY "tmp venue staff direct update" ON matches
          FOR UPDATE USING (can_edit_match(venue_id)) WITH CHECK (can_edit_match(venue_id));
        SELECT set_config('request.jwt.claim.sub', '${U.staff1}', true);
        SELECT set_config('request.jwt.claim.role', 'authenticated', true);
        SET LOCAL ROLE authenticated;`)
      const r = await attempt(db, `UPDATE matches SET home_team_id = 2003 WHERE id = 1 RETURNING id`)
      return (!r.ok && r.code === '42501') || `止まらなかった: ${describe(r)}`
    } finally {
      await db.exec('ROLLBACK')
    }
  })

  await check('admin: 試合のスコアを直接更新しても順位表が追随する（トリガー） [R-04]', async () => {
    const r = await as(db, asUser(U.admin), () =>
      attempt(db, `UPDATE matches SET home_score_half2 = 2, home_score_total = 3 WHERE id = 1 RETURNING id`))
    if (!r.ok || r.rows.length !== 1) return describe(r)
    const s1 = await standingOf(2, 2001)
    return (s1?.goals_for === 3 && s1?.goal_difference === 2) || `順位表: ${JSON.stringify(s1)}`
  })

  await check('会場担当: 自分を admin にできない・担当会場を付け替えられない [R-01]', async () => {
    const tries = await as(db, asUser(U.staff1), async () => [
      await attempt(db, `UPDATE profiles SET role = 'admin' WHERE id = '${U.staff1}' RETURNING id`),
      await attempt(db, `UPDATE profiles SET venue_id = 202 WHERE id = '${U.staff1}' RETURNING id`),
    ])
    const p = await one(db, `SELECT role::text, venue_id FROM profiles WHERE id = '${U.staff1}'`)
    return (tries.every(blocked) && p.role === 'venue_staff' && p.venue_id === 201) || JSON.stringify(p)
  })

  await check('会場担当: 得点者の保存に失敗したら、スコアも得点者も元のまま（1 トランザクション） [R-13]', async () => {
    const before = await one(db, `SELECT home_score_total, (SELECT count(*) FROM goals WHERE match_id = 1)::int AS goals FROM matches WHERE id = 1`)
    const tries = await as(db, asUser(U.staff1), async () => [
      // この試合に出ていないチームの得点者
      await saveResult(1, score(5, 0, 0, 0), [{ team_id: 2003, player_name: '別チーム', minute: 1, half: 1 }]),
      // 存在しない選手 ID（外部キー違反）
      await saveResult(1, score(5, 0, 0, 0), [{ team_id: 2001, player_id: 999999, player_name: '不明', minute: 1, half: 1 }]),
    ])
    const after = await one(db, `SELECT home_score_total, (SELECT count(*) FROM goals WHERE match_id = 1)::int AS goals FROM matches WHERE id = 1`)
    if (tries.some((t) => t.ok)) return `保存できてしまった`
    return JSON.stringify(before) === JSON.stringify(after) || `変わった: ${JSON.stringify(before)} → ${JSON.stringify(after)}`
  })

  await check('会場担当: 他の端末が先に更新していたら保存を拒否する（updated_at の食い違い） [R-13]', async () => {
    const stale = (await one(db, `SELECT (updated_at - interval '1 minute')::text AS t FROM matches WHERE id = 1`)).t
    const fresh = (await one(db, `SELECT updated_at::text AS t FROM matches WHERE id = 1`)).t
    const [r1, r2] = await as(db, asUser(U.staff1), async () => [
      await saveResult(1, score(1, 1, 0, 1), null, stale),
      await saveResult(1, score(1, 1, 0, 1), null, fresh),
    ])
    if (r1.ok) return '古い updated_at でも保存できてしまった'
    if (r1.code !== 'UC002') return `想定外のエラー: ${describe(r1)}`
    return r2.ok || `最新の updated_at なのに失敗: ${describe(r2)}`
  })

  await check('会場担当: 選手名簿は読める（結果入力の選手選択に必要）が、連絡先は読めない', async () =>
    as(db, asUser(U.staff1), async () => {
      const p = await attempt(db, `SELECT id FROM players`)
      if (!(p.ok && p.rows.length === 2)) return `players: ${describe(p)}`
      for (const t of existing(['staff', 'report_recipients', 'sender_settings'])) {
        const r = await attempt(db, `SELECT * FROM ${t}`)
        if (!blocked(r)) return `${t} が読めてしまう`
      }
      return true
    }))

  await check('会場担当: 日程の置換・マスタの追加はできない [R-11]', async () => {
    const payload = JSON.stringify([{ venue_id: 201, home_team_id: 2001, away_team_id: 2002, match_date: '2026-03-20', match_time: '09:00', match_order: 1 }])
    const tries = await as(db, asUser(U.staff1), async () => [
      await attempt(db, `SELECT replace_preliminary_schedule(2, $1::jsonb, NULL, true)`, [payload]),
      await attempt(db, `SELECT replace_stage_matches(2, ARRAY['training'], '[]'::jsonb, true)`),
      await attempt(db, `INSERT INTO leagues (tournament_id, name) VALUES (2, 'x') RETURNING id`),
      await attempt(db, `INSERT INTO regions (tournament_id, name) VALUES (2, 'x') RETURNING id`),
      await attempt(db, `DELETE FROM matches WHERE id = 4 RETURNING id`),
      await attempt(db, `INSERT INTO matches (tournament_id, venue_id, match_date, match_time, match_order) VALUES (2, 201, '2026-03-20', '16:00', 9) RETURNING id`),
    ])
    const leaked = tries.filter((r) => !blocked(r))
    const n = (await one(db, `SELECT count(*)::int AS n FROM matches WHERE tournament_id = 2`)).n
    return (leaked.length === 0 && n === 7) || `通ってしまった操作 ${leaked.length} 件 / 試合数 ${n}`
  })

  // ===== 順位表の計算 =====
  await check('順位表: 引き分け・同率の扱い（勝点→得失点差→総得点、その先はチーム ID 順で「同率」と記録） [R-15]', async () => {
    const r = await as(db, asUser(U.admin), () => saveResult(2, score(1, 0, 0, 1), []))
    if (!r.ok) return describe(r)
    // この時点: 2001 = 1勝(3-1) / 2003・2004 = 1分(1-1) / 2002 = 1敗
    const s = await standings(2)
    const by = Object.fromEntries(s.map((x) => [x.team_id, x]))
    if (!(by[2001].rank === 1 && by[2003].rank === 2 && by[2004].rank === 3 && by[2002].rank === 4)) return `順位: ${JSON.stringify(s.map((x) => [x.team_id, x.rank]))}`
    if (!(by[2003].points === 1 && by[2003].drawn === 1 && by[2004].points === 1)) return `勝点: ${JSON.stringify([by[2003], by[2004]])}`
    if (!(by[2003].rank_reason && by[2004].rank_reason)) return `同率の記録が無い: ${JSON.stringify([by[2003].rank_reason, by[2004].rank_reason])}`
    if (by[2001].rank_reason !== null || by[2002].rank_reason !== null) return '同率でないチームに同率の記録がある'
    return (by[2001].overall_rank === 1 && by[2003].overall_rank === 2 && by[2004].overall_rank === 3 && by[2002].overall_rank === 4) ||
      `総合順位: ${JSON.stringify(s.map((x) => [x.team_id, x.overall_rank]))}`
  })

  await check('順位表: B戦の結果は順位に入らない', async () => {
    const before = JSON.stringify(await standings(2))
    const r = await as(db, asUser(U.admin), () => saveResult(3, score(0, 0, 3, 2), []))
    if (!r.ok) return describe(r)
    return before === JSON.stringify(await standings(2)) || 'B戦で順位表が変わった'
  })

  await check('順位表: 準決勝・研修試合の結果は予選の順位表に入らない（1リーグ制） [R-06]', async () => {
    const before = JSON.stringify(await standings(2))
    const r = await as(db, asUser(U.admin), () => saveResult(6, score(3, 0, 0, 0), []))
    if (!r.ok) return describe(r)
    // 準決勝（試合 5）は上で完了済み。研修試合（試合 6）も完了にした。
    const after = await standings(2)
    if (before !== JSON.stringify(after)) return `最終日の結果で順位表が変わった: ${JSON.stringify(after.map((x) => [x.team_id, x.played, x.points]))}`
    return after.every((x) => x.played <= 1) || '試合数が増えている'
  })

  await check('順位表: 1 大会 1 チーム 1 行（同じチームの行を二重に入れられない） [R-05]', async () => {
    const dup = await attempt(db, `INSERT INTO standings (tournament_id, team_id, points) VALUES (2, 2001, 0)`)
    if (dup.ok) return '重複行を挿入できてしまった'
    const n = await one(db, `SELECT count(*)::int AS n, count(DISTINCT team_id)::int AS d FROM standings WHERE tournament_id = 2`)
    return (n.n === 4 && n.d === 4) || JSON.stringify(n)
  })

  await check('順位表: 再計算を何度呼んでも同じ結果（行が増えない・変わらない） [R-05]', async () => {
    const before = JSON.stringify(await standings(2))
    const tries = await as(db, asUser(U.staff1), async () => [
      await attempt(db, `SELECT recalculate_standings(2)`),
      await attempt(db, `SELECT recalculate_standings(2)`),
    ])
    if (!tries.every((t) => t.ok)) return tries.map(describe).join(' / ')
    return before === JSON.stringify(await standings(2)) || '再計算で結果が変わった'
  })

  await check('順位表: 却下・承認待ちの試合は数えず、承認すると数える', async () => {
    const played = async () => (await standingOf(2, 2003)).played
    await as(db, asUser(U.admin), () => attempt(db, `UPDATE matches SET approval_status = 'rejected' WHERE id = 2`))
    const rejected = await played()
    await as(db, asUser(U.admin), () => attempt(db, `UPDATE matches SET approval_status = 'pending' WHERE id = 2`))
    const pending = await played()
    await as(db, asUser(U.admin), () => attempt(db, `UPDATE matches SET approval_status = 'approved' WHERE id = 2`))
    const approved = await played()
    await as(db, asUser(U.admin), () => attempt(db, `UPDATE matches SET approval_status = NULL WHERE id = 2`))
    const none = await played()
    return (rejected === 0 && pending === 0 && approved === 1 && none === 1) || JSON.stringify({ rejected, pending, approved, none })
  })

  await check('順位表: 結果をリセットすると順位表からも消える [R-14]', async () => {
    const r = await as(db, asUser(U.staff2), () => attempt(db, `SELECT * FROM reset_match_result(2)`))
    if (!r.ok) return describe(r)
    const m = await one(db, `SELECT status::text, home_score_total, result, (SELECT count(*) FROM goals WHERE match_id = 2)::int AS goals FROM matches WHERE id = 2`)
    if (!(m.status === 'scheduled' && m.home_score_total === null && m.result === null && m.goals === 0)) return `試合: ${JSON.stringify(m)}`
    const s = await standingOf(2, 2003)
    return (s.played === 0 && s.points === 0) || `順位表に残っている: ${JSON.stringify(s)}`
  })

  await check('順位表: 勝敗は合計スコアから決める（result 列が食い違っていても左右されない）。スコアが空の完了試合は数えない [独立レビュー 中1]', async () => {
    // 管理者がテーブルを直接直した場合を想定（会場担当は直接は書けない）。試合 4 = L2(2002) 対 L4(2004)
    const admin = (sql) => as(db, asUser(U.admin), () => attempt(db, sql))
    const r1 = await admin(`UPDATE matches SET status = 'completed', home_score_total = 0, away_score_total = 5, result = 'home_win' WHERE id = 4 RETURNING id`)
    if (!r1.ok) return describe(r1)
    const home = await standingOf(2, 2002)
    const away = await standingOf(2, 2004)
    await admin(`UPDATE matches SET home_score_total = NULL, away_score_total = NULL, result = NULL WHERE id = 4`)
    const empty = await standingOf(2, 2004)
    // 元に戻す
    await admin(`UPDATE matches SET status = 'scheduled', home_score_total = NULL, away_score_total = NULL, result = NULL WHERE id = 4`)
    if (!(away.won === 1 && away.points === 3 && away.goals_for === 5 && home.lost === 2 && home.won === 0)) {
      return `0-5 なのに result 列（home_win）を信じている: home=${JSON.stringify([home.won, home.lost, home.points])} away=${JSON.stringify([away.won, away.lost, away.points])}`
    }
    return empty.played === 0 || `スコアが空の完了試合を数えている（0-0 の引き分け扱い）: ${JSON.stringify(empty)}`
  })

  await check('承認: 承認済みの試合を会場担当が保存し直すと「承認待ち」に戻り、承認されるまで順位に入らない [独立レビュー 中2]', async () => {
    const admin = (sql) => as(db, asUser(U.admin), () => attempt(db, sql))
    // 試合 1（L1 3-1 L2）を承認済みにする
    await admin(`UPDATE matches SET approval_status = 'approved', approved_by = '${U.admin}', approved_at = now() WHERE id = 1`)
    // 会場担当が 0-2 に書き換える
    const r = await as(db, asUser(U.staff1), () => saveResult(1, score(0, 0, 2, 0)))
    if (!r.ok) return describe(r)
    const m = await one(db, `SELECT approval_status::text AS a, approved_by, approved_at FROM matches WHERE id = 1`)
    if (m.a !== 'pending') return `承認状態が ${m.a} のまま（未承認の新しいスコアが承認済みとして残る）`
    if (m.approved_by !== null || m.approved_at !== null) return `承認者・承認時刻が残っている: ${JSON.stringify(m)}`
    const s = await standingOf(2, 2002)
    if (s.won !== 0) return `承認待ちのスコアが順位に入っている: ${JSON.stringify(s)}`
    // 管理者が承認すると数える。管理者自身の保存では承認済みのまま
    await admin(`UPDATE matches SET approval_status = 'approved', approved_by = '${U.admin}', approved_at = now() WHERE id = 1`)
    if ((await standingOf(2, 2002)).won !== 1) return '承認しても順位に入らない'
    const byAdmin = await as(db, asUser(U.admin), () => saveResult(1, score(1, 2, 0, 1)))
    if (!byAdmin.ok) return describe(byAdmin)
    const after = (await one(db, `SELECT approval_status::text AS a FROM matches WHERE id = 1`)).a
    return after === 'approved' || `管理者が保存したのに承認状態が ${after} になった`
  })

  await check('承認・照合: 承認済みの試合のリセットも「承認待ち」に戻る。古い画面からのリセットは拒否する [独立レビュー 中2・軽1]', async () => {
    const admin = (sql) => as(db, asUser(U.admin), () => attempt(db, sql))
    const reset = (id, expected) => attempt(db, `SELECT * FROM reset_match_result($1, $2::timestamptz)`, [id, expected])
    // 試合 1 は直前の検査で「承認済み・3-1」
    const stale = (await one(db, `SELECT (updated_at - interval '1 minute')::text AS t FROM matches WHERE id = 1`)).t
    const fresh = (await one(db, `SELECT updated_at::text AS t FROM matches WHERE id = 1`)).t
    const [r1, r2] = await as(db, asUser(U.staff1), async () => [await reset(1, stale), await reset(1, fresh)])
    if (r1.ok) return '古い updated_at でもリセットできてしまった'
    if (r1.code !== 'UC002') return `想定外のエラー: ${describe(r1)}`
    if (!r2.ok) return `最新の updated_at なのに失敗: ${describe(r2)}`
    const m = await one(db, `SELECT status::text AS s, approval_status::text AS a FROM matches WHERE id = 1`)
    if (!(m.s === 'scheduled' && m.a === 'pending')) return `リセット後: ${JSON.stringify(m)}（承認待ちに戻っていない）`
    // 会場担当が入れ直しても、承認されるまで順位に入らない
    const again = await as(db, asUser(U.staff1), () => saveResult(1, score(0, 0, 4, 0)))
    if (!again.ok) return describe(again)
    const s = await standingOf(2, 2002)
    if (s.played !== 0) return `承認待ちの入れ直しが順位に入っている: ${JSON.stringify(s)}`
    // 以降の検査のために、承認フロー未使用（NULL）・3-1 の状態に戻す
    await admin(`UPDATE matches SET approval_status = NULL, approved_by = NULL, approved_at = NULL WHERE id = 1`)
    const restore = await as(db, asUser(U.admin), () => saveResult(1, score(1, 2, 0, 1)))
    return restore.ok || describe(restore)
  })

  await check('順位表: グループ制はグループごとに順位を付け、準決勝は数えない [R-06]', async () => {
    const tries = await as(db, asUser(U.admin), async () => [
      await saveResult(11, score(2, 0, 0, 0), []), // A1 2-0 A2
      await saveResult(12, score(0, 0, 0, 1), []), // A2 0-1 A3
      await saveResult(13, score(1, 1, 1, 1), []), // B1 2-2 B2
      await saveResult(14, score(4, 0, 0, 0), []), // 準決勝 A1 4-0 B1（順位表に入れてはいけない）
    ])
    if (!tries.every((t) => t.ok)) return tries.map(describe).join(' / ')
    const s = await standings(1)
    if (s.length !== 5) return `行数が ${s.length}（チーム数 5 と一致しない = 二重に入っている）`
    const by = Object.fromEntries(s.map((x) => [x.team_id, x]))
    if (!s.every((x) => x.group_id !== null)) return 'グループなしの行が混ざっている'
    if (!(by[1001].rank === 1 && by[1003].rank === 2 && by[1002].rank === 3)) return `グループ A: ${JSON.stringify([by[1001].rank, by[1003].rank, by[1002].rank])}`
    if (!(by[1004].rank === 1 && by[1005].rank === 2 && by[1004].rank_reason && by[1005].rank_reason)) return `グループ B: ${JSON.stringify([by[1004], by[1005]])}`
    if (!(by[1001].played === 1 && by[1001].goals_for === 2 && by[1004].played === 1)) return `準決勝が数えられている: ${JSON.stringify([by[1001], by[1004]])}`
    const winners = await rows(db, `SELECT team_id FROM standings WHERE tournament_id = 1 AND rank = 1 ORDER BY group_id`)
    return (winners.length === 2 && winners[0].team_id === 1001 && winners[1].team_id === 1004) || `各グループ 1 位: ${JSON.stringify(winners)}`
  })

  await check('順位表: チームのグループを変える・試合を消すと自動で計算し直す', async () => {
    await as(db, asUser(U.admin), () => attempt(db, `UPDATE teams SET group_id = 'B' WHERE id = 1003`))
    const moved = await standingOf(1, 1003)
    // A3 がグループ B に移ると、A2-A3 の試合（試合 12）は同じグループの試合ではなくなる
    if (!(moved.group_id === 'B' && moved.played === 0)) return `移動後: ${JSON.stringify(moved)}`
    await as(db, asUser(U.admin), () => attempt(db, `DELETE FROM matches WHERE id = 11`))
    const a1 = await standingOf(1, 1001)
    return (a1.played === 0 && a1.points === 0) || `試合削除後: ${JSON.stringify(a1)}`
  })

  // ===== 管理者（admin）=====
  await check('admin: 連絡先・全 profile を読める／マスタを書ける', async () =>
    as(db, asUser(U.admin), async () => {
      const c = await one(db, `SELECT (SELECT count(*) FROM staff)::int AS staff, (SELECT count(*) FROM profiles)::int AS profiles,
                                      (SELECT count(*) FROM sender_settings WHERE tournament_id = 2)::int AS ss`)
      if (!(c.staff === 1 && c.profiles >= 5 && c.ss === 1)) return JSON.stringify(c)
      if (present.has('report_recipients')) {
        const rr = (await one(db, `SELECT count(*)::int AS n FROM report_recipients`)).n
        if (rr !== 1) return `report_recipients: ${rr} 行`
      }
      const w = [
        await attempt(db, `INSERT INTO leagues (tournament_id, name) VALUES (2, '県2部') RETURNING id`),
        await attempt(db, `UPDATE sender_settings SET contact = '048-222-2222' WHERE tournament_id = 2 RETURNING id`),
        await attempt(db, `INSERT INTO outstanding_players (tournament_id, player_name, award_type) VALUES (2, '優秀B', 'outstanding') RETURNING id`),
      ]
      return w.every((r) => r.ok && r.rows.length === 1) || w.map(describe).join(' / ')
    }))

  await check('無効化された管理者（is_active = false）は書けない [R-34]', async () => {
    const tries = await as(db, asUser(U.exAdmin), async () => [
      await attempt(db, `UPDATE tournaments SET name = '改ざん' WHERE id = 2 RETURNING id`),
      await attempt(db, `DELETE FROM matches WHERE id = 4 RETURNING id`),
      await saveResult(4, score(1, 0, 0, 0)),
      await attempt(db, `SELECT replace_stage_matches(2, ARRAY['training'], '[]'::jsonb, true)`),
    ])
    return tries.every(blocked) || tries.map(describe).join(' / ')
  })

  const prelim = (over = {}) => [
    { venue_id: 201, home_team_id: 2001, away_team_id: 2003, match_date: '2026-03-20', match_time: '09:00', match_order: 1, is_b_match: false },
    { venue_id: 202, home_team_id: 2002, away_team_id: 2004, match_date: '2026-03-20', match_time: '09:00', match_order: 2, is_b_match: false },
    { venue_id: 201, home_team_id: 2001, away_team_id: 2004, match_date: '2026-03-21', match_time: '09:00', match_order: 3, is_b_match: true, ...over },
  ]
  const assignments = [
    { venue_id: 201, team_id: 2001, match_day: 1, slot_order: 1 },
    { venue_id: 201, team_id: 2003, match_day: 1, slot_order: 2 },
    { venue_id: 202, team_id: 2002, match_day: 1, slot_order: 1 },
    { venue_id: 202, team_id: 2004, match_day: 1, slot_order: 2 },
  ]
  const scheduleState = async () =>
    JSON.stringify({
      matches: await rows(db, `SELECT id, home_team_id, away_team_id, status::text, home_score_total FROM matches WHERE tournament_id = 2 AND stage = 'preliminary' ORDER BY id`),
      goals: (await one(db, `SELECT count(*)::int AS n FROM goals g JOIN matches m ON m.id = g.match_id WHERE m.tournament_id = 2 AND m.stage = 'preliminary'`)).n,
      assignments: await rows(db, `SELECT venue_id, team_id, match_day, slot_order FROM venue_assignments WHERE tournament_id = 2 ORDER BY 1, 2, 3`),
    })
  const replacePrelim = (matches, assign, force) =>
    attempt(db, `SELECT replace_preliminary_schedule(2, $1::jsonb, $2::jsonb, $3) AS r`, [
      JSON.stringify(matches), assign === null ? null : JSON.stringify(assign), force,
    ])

  await check('admin: 結果が入力済みの予選があると、日程の置換は確認なしでは拒否され、何も変わらない [R-09]', async () => {
    const before = await scheduleState()
    const r = await as(db, asUser(U.admin), () => replacePrelim(prelim(), assignments, false))
    if (r.ok) return '結果入力済みなのに置換できてしまった'
    if (r.code !== 'UC001') return `想定外のエラー: ${describe(r)}`
    return before === (await scheduleState()) || '拒否されたのにデータが変わっている'
  })

  await check('admin: 置換の途中で失敗したら、試合も会場配置も元のまま（半端に残らない） [R-09]', async () => {
    const before = await scheduleState()
    const tries = await as(db, asUser(U.admin), async () => [
      // 別の大会のチームが混ざっている
      await replacePrelim(prelim({ away_team_id: 1001 }), assignments, true),
      // 日付が不正（挿入の途中で失敗する）
      await replacePrelim(prelim({ match_date: '2026-02-31' }), assignments, true),
      // 会場配置が不正（同じチームを同じ日に 2 回）
      await replacePrelim(prelim(), [...assignments, { venue_id: 202, team_id: 2001, match_day: 1, slot_order: 3 }], true),
      // 試合が空
      await replacePrelim([], assignments, true),
    ])
    if (tries.some((t) => t.ok)) return `失敗するはずの置換が通った: ${tries.map(describe).join(' / ')}`
    return before === (await scheduleState()) || '失敗したのにデータが変わっている'
  })

  await check('admin: ホームとアウェイが同じチームの試合は、日程の置換で拒否され、何も変わらない [独立レビュー 軽5]', async () => {
    const before = await scheduleState()
    const others = async () => JSON.stringify(await rows(db, `SELECT id, stage::text, home_team_id, away_team_id FROM matches WHERE tournament_id = 2 AND stage <> 'preliminary' ORDER BY id`))
    const othersBefore = await others()
    const selfMatch = [{ stage: 'training', venue_id: 202, home_team_id: 2003, away_team_id: 2003, match_date: '2026-03-22', match_time: '09:00', match_order: 1 }]
    const tries = await as(db, asUser(U.admin), async () => [
      await replacePrelim(prelim({ away_team_id: 2001 }), assignments, true),
      await attempt(db, `SELECT replace_stage_matches(2, ARRAY['training'], $1::jsonb, true)`, [JSON.stringify(selfMatch)]),
    ])
    if (tries.some((t) => t.ok)) return `同じチームどうしの試合が通った: ${tries.map(describe).join(' / ')}`
    if (tries.some((t) => t.code !== '22023')) return `想定外のエラー: ${tries.map(describe).join(' / ')}`
    return (before === (await scheduleState()) && othersBefore === (await others())) || '拒否されたのにデータが変わっている'
  })

  await check('admin: 上書きを明示すれば、予選の試合・会場配置・順位表が 1 回でまとめて置き換わる [R-09]', async () => {
    const r = await as(db, asUser(U.admin), () => replacePrelim(prelim(), assignments, true))
    if (!r.ok) return describe(r)
    const res = r.rows[0].r
    if (!(res.inserted === 3 && res.deleted === 4 && res.assignments === 4 && res.results_discarded >= 1)) return `戻り値: ${JSON.stringify(res)}`
    const c = await one(db, `SELECT (SELECT count(*) FROM matches WHERE tournament_id = 2 AND stage = 'preliminary')::int AS prelim,
                                    (SELECT count(*) FROM matches WHERE tournament_id = 2 AND stage <> 'preliminary')::int AS others,
                                    (SELECT count(*) FROM venue_assignments WHERE tournament_id = 2)::int AS assign,
                                    (SELECT count(*) FROM matches WHERE tournament_id = 2 AND stage = 'preliminary' AND is_b_match)::int AS b,
                                    (SELECT COALESCE(sum(played), 0) FROM standings WHERE tournament_id = 2)::int AS played`)
    return (c.prelim === 3 && c.others === 3 && c.assign === 4 && c.b === 1 && c.played === 0) || JSON.stringify(c)
  })

  const finals = [
    { stage: 'semifinal', venue_id: 201, home_team_id: 2001, away_team_id: 2004, match_date: '2026-03-22', match_time: '09:00', match_order: 1, notes: '準決勝1' },
    { stage: 'semifinal', venue_id: 202, home_team_id: 2002, away_team_id: 2003, match_date: '2026-03-22', match_time: '09:00', match_order: 2, notes: '準決勝2' },
    { stage: 'third_place', venue_id: 201, home_team_id: null, away_team_id: null, match_date: '2026-03-22', match_time: '11:00', match_order: 3, home_seed: 'SF1敗者', away_seed: 'SF2敗者' },
    { stage: 'final', venue_id: 201, home_team_id: null, away_team_id: null, match_date: '2026-03-22', match_time: '13:00', match_order: 4, home_seed: 'SF1勝者', away_seed: 'SF2勝者' },
  ]
  const replaceStages = (stages, matches, force) =>
    attempt(db, `SELECT replace_stage_matches(2, $1::text[], $2::jsonb, $3) AS r`, [stages, JSON.stringify(matches), force])

  await check('admin: 最終日の置換も、結果入力済みなら確認なしでは拒否（準決勝の結果を守る） [R-09]', async () => {
    const before = JSON.stringify(await rows(db, `SELECT id, stage::text, home_pk FROM matches WHERE tournament_id = 2 AND stage <> 'preliminary' ORDER BY id`))
    const r = await as(db, asUser(U.admin), () => replaceStages(['semifinal', 'third_place', 'final', 'training'], finals, false))
    if (r.ok) return '準決勝の結果があるのに置換できてしまった'
    if (r.code !== 'UC001') return `想定外のエラー: ${describe(r)}`
    const after = JSON.stringify(await rows(db, `SELECT id, stage::text, home_pk FROM matches WHERE tournament_id = 2 AND stage <> 'preliminary' ORDER BY id`))
    return before === after || '拒否されたのにデータが変わっている'
  })

  await check('admin: 最終日の置換は指定したステージだけを入れ替え、予選には触れない [R-09]', async () => {
    const bad = await as(db, asUser(U.admin), async () => [
      await replaceStages(['preliminary'], [], true), // 予選はこの関数では扱わない
      await replaceStages(['semifinal'], finals, true), // 指定外のステージ（決勝など）が混ざっている
    ])
    if (bad.some((t) => t.ok)) return '不正な指定が通った'
    const r = await as(db, asUser(U.admin), () => replaceStages(['semifinal', 'third_place', 'final', 'training'], finals, true))
    if (!r.ok) return describe(r)
    const c = await one(db, `SELECT (SELECT count(*) FROM matches WHERE tournament_id = 2 AND stage = 'preliminary')::int AS prelim,
                                    (SELECT count(*) FROM matches WHERE tournament_id = 2 AND stage = 'semifinal')::int AS sf,
                                    (SELECT count(*) FROM matches WHERE tournament_id = 2 AND stage = 'final' AND home_team_id IS NULL AND home_seed = 'SF1勝者')::int AS fin,
                                    (SELECT count(*) FROM matches WHERE tournament_id = 2 AND stage = 'training')::int AS training`)
    return (c.prelim === 3 && c.sf === 2 && c.fin === 1 && c.training === 0) || JSON.stringify(c)
  })

  await check('admin: 対戦チームが未定の試合には結果を入力できない', async () => {
    const id = (await one(db, `SELECT id FROM matches WHERE tournament_id = 2 AND stage = 'final'`)).id
    const r = await as(db, asUser(U.admin), () => saveResult(id, score(1, 0, 0, 0)))
    return (!r.ok && r.code === '22023') || describe(r)
  })

  // ===== 新規ユーザー =====
  await check('新規ユーザーは viewer として登録され、自分では昇格できない [R-01]', async () => {
    await db.query(`INSERT INTO auth.users (id, email) VALUES ('${U.newcomer}', 'someone@example.test')`)
    const p = await one(db, `SELECT role::text, is_active FROM profiles WHERE id = '${U.newcomer}'`)
    if (!(p?.role === 'viewer')) return `profile: ${JSON.stringify(p)}`
    const r = await as(db, asUser(U.newcomer), () => attempt(db, `UPDATE profiles SET role = 'admin' WHERE id = '${U.newcomer}' RETURNING id`))
    const now = (await one(db, `SELECT role::text FROM profiles WHERE id = '${U.newcomer}'`)).role
    return (blocked(r) && now === 'viewer') || `role = ${now}`
  })
}

// ---------------------------------------------------------------------
// DB の作り方
// ---------------------------------------------------------------------
function sharedBlock(sql) {
  const b = sql.indexOf(SHARED_BEGIN)
  const e = sql.indexOf(SHARED_END)
  return b >= 0 && e > b ? sql.slice(b, e + SHARED_END.length) : null
}

/** レビュー前の状態を git から取り出す（取り出せなければ null） */
function loadHistory() {
  try {
    return {
      initialSchema: git(['show', `${INITIAL_SCHEMA_REV}:supabase/schema.sql`]),
      baselineSchema: git(['show', `${BASELINE_REV}:supabase/schema.sql`]),
      oldMigrations: readdirSync(MIGRATIONS_DIR)
        .filter((f) => f.endsWith('.sql') && f < NEW_MIGRATION)
        .sort(),
    }
  } catch {
    return null
  }
}

/** 既存 DB の再現: 初版スキーマに旧 migration を古い順に全部流す（新 migration はまだ流さない） */
async function buildLegacyDb(history) {
  const db = await newDb()
  await db.exec(history.initialSchema)
  for (const f of history.oldMigrations) {
    try {
      await db.exec(readSql(join(MIGRATIONS_DIR, f)))
    } catch (e) {
      await db.close()
      throw new Error(`旧 migration ${f} が流せない: ${e.message}`)
    }
  }
  return db
}

async function buildDb(schemaSql, sabotage) {
  const db = await newDb()
  await db.exec(schemaSql)
  if (sabotage) await db.exec(sabotageSql(sabotage, schemaSql))
  await seed(db)
  return db
}

// ---------------------------------------------------------------------
// ファイル同士・DB 同士の突き合わせ
// ---------------------------------------------------------------------
const STRICT = ['policies', 'rls', 'functions', 'triggers', 'columns']
const INFO = ['columnTypes', 'indexes']

function reportInfoDiff(fresh, snap) {
  const info = diffSnapshots(fresh, snap, INFO)
  if (info.length) {
    console.log(`        （参考・失敗にしない）列の型・既定値・索引の違い ${info.length} 件。左 = schema.sql で作った DB、右 = 比較相手:`)
    for (const line of info) console.log(`        ${line}`)
  }
}

async function runParity(rec, schemaSql, migrationSql, history) {
  const { check, skip } = rec

  await check('整合: 共有ブロックが schema.sql と migration で一字一句同じ', async () => {
    const a = sharedBlock(schemaSql)
    const b = sharedBlock(migrationSql)
    if (!a || !b) return '共有ブロックの目印が見つからない'
    return a === b || '共有ブロックの内容が食い違っている（schema.sql を直したら migration にも写すこと）'
  })

  let fresh
  await check('整合: schema.sql は 2 回流しても同じ結果（冪等）', async () => {
    const db = await newDb()
    await db.exec(schemaSql)
    fresh = await snapshot(db)
    await db.exec(schemaSql)
    const d = diffSnapshots(fresh, await snapshot(db), [...STRICT, ...INFO])
    await db.close()
    return d.length === 0 || d.join('\n        ')
  })

  if (!history) {
    skip('整合: 既存 DB（旧スキーマ＋全 migration）との突き合わせ', 'git から旧スキーマを取り出せない、または --no-parity')
    return
  }

  await check(
    `整合: 初版スキーマ＋旧 migration ${history.oldMigrations.length} 本＋新 migration ＝ schema.sql で作った DB（ポリシー・関数・トリガー・列・RLS）`,
    async () => {
      const db = await buildLegacyDb(history)
      // 旧実装が残しがちなデータ: standings の重複行
      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES ('${U.admin}', 'admin@example.test');
        INSERT INTO venues (id, tournament_id, name) VALUES (101, 1, '会場');
        INSERT INTO teams (id, tournament_id, name, group_id) VALUES (1001, 1, 'A1', 'A'), (1002, 1, 'A2', 'A');
        INSERT INTO matches (id, tournament_id, group_id, venue_id, home_team_id, away_team_id, match_date, match_time, match_order, stage, status, home_score_total, away_score_total, result)
          VALUES (11, 1, 'A', 101, 1001, 1002, '2025-08-01', '09:00', 1, 'preliminary', 'completed', 2, 0, 'home_win');
        INSERT INTO standings (tournament_id, group_id, team_id, rank, played, points) VALUES
          (1, 'A', 1001, 1, 1, 3), (1, 'A', 1002, 2, 1, 0), (1, 'A', 1001, 1, 1, 3), (1, 'A', 1002, 2, 1, 0);
      `)
      try {
        await db.exec(migrationSql)
        await db.exec(migrationSql) // 2 回流しても同じ
      } catch (e) {
        await db.close()
        return `新 migration が流せない: ${e.message}`
      }
      const snap = await snapshot(db)
      const st = (await db.query(`SELECT team_id, played, points, rank FROM standings WHERE tournament_id = 1 ORDER BY team_id`)).rows
      await db.close()
      const d = diffSnapshots(fresh, snap, STRICT)
      if (d.length) return d.join('\n        ')
      reportInfoDiff(fresh, snap)
      return (
        (st.length === 2 && st[0].played === 1 && st[0].points === 3 && st[0].rank === 1 && st[1].points === 0) ||
        `standings の重複整理・再計算が期待どおりでない: ${JSON.stringify(st)}`
      )
    }
  )

  await check('整合: 修正前の schema.sql で作った DB＋新 migration ＝ schema.sql で作った DB', async () => {
    const db = await newDb()
    await db.exec(history.baselineSchema)
    try {
      await db.exec(migrationSql)
    } catch (e) {
      await db.close()
      return `新 migration が流せない: ${e.message}`
    }
    const snap = await snapshot(db)
    await db.close()
    const d = diffSnapshots(fresh, snap, STRICT)
    if (d.length) return d.join('\n        ')
    reportInfoDiff(fresh, snap)
    return true
  })
}

// ---------------------------------------------------------------------
// 実行
// ---------------------------------------------------------------------
function summarize(rec) {
  const total = rec.results.length
  const skipped = rec.results.filter((r) => r.skipped).length
  const failed = rec.results.filter((r) => !r.ok).length
  return { total, skipped, failed, passed: total - skipped - failed }
}

function finish(rec) {
  const s = summarize(rec)
  console.log(`\n結果: ${s.total} 項目中 成功 ${s.passed} / 失敗 ${s.failed} / 省略 ${s.skipped}`)
  process.exit(s.failed === 0 ? 0 : 1)
}

async function selfTest(schemaSql) {
  // わざと壊した DB では検査が失敗することを確かめる（検査そのものの検査）
  // 前提: 壊していない DB では全部成功すること（そうでないと「検出できた」に意味が無い）
  {
    const rec = makeRecorder(true)
    const db = await buildDb(schemaSql, null)
    await runSuite(db, rec)
    await db.close()
    const s = summarize(rec)
    if (s.failed > 0) {
      console.log(`自己検査を中止: 壊していない DB で ${s.failed} 件が失敗している。先に通常の実行を通すこと`)
      process.exit(1)
    }
    console.log(`PASS  前提: 壊していない DB では ${s.passed} 件すべて成功`)
  }
  let detected = 0
  for (const [name, s] of Object.entries(SABOTAGES)) {
    const rec = makeRecorder(true)
    const realLog = console.log
    console.log = () => {}
    let db
    try {
      db = await buildDb(schemaSql, name)
      await runSuite(db, rec)
    } catch (e) {
      // 検査データを入れる段階で DB がエラーを返した（＝壊れていることは分かる）
      rec.results.push({ name: `検査データを入れられない: ${e?.code ?? ''} ${String(e?.message ?? e)}`, ok: false, detail: '' })
    } finally {
      console.log = realLog
      await db?.close().catch(() => {})
    }
    const failed = rec.results.filter((r) => !r.ok)
    if (failed.length > 0) detected++
    console.log(
      `${failed.length > 0 ? 'PASS' : 'FAIL'}  壊し方「${name}」: ${s.label} → 検査 ${failed.length} 件が失敗${failed.length ? '（検出できた）' : '（検出できない！）'}`
    )
    for (const f of failed) console.log(`        ・${f.name}`)
  }
  const n = Object.keys(SABOTAGES).length
  console.log(`\n自己検査: ${n} 通りの壊し方のうち ${detected} 通りを検出（未検出 ${n - detected}）`)
  process.exit(detected === n ? 0 : 1)
}

async function main() {
  const schemaPath = opt.schema ?? SCHEMA_PATH
  const schemaSql = readSql(schemaPath)
  const migrationSql = readSql(join(MIGRATIONS_DIR, NEW_MIGRATION))
  const probe = await newDb()
  console.log(`# ${(await probe.query('SELECT version() AS v')).rows[0].v}`)
  await probe.close()

  if (opt.sabotage && !SABOTAGES[opt.sabotage]) {
    console.error(`--sabotage は次のどれか: ${Object.keys(SABOTAGES).join(', ')}`)
    process.exit(2)
  }
  if (opt.baseline && !['new', 'existing'].includes(opt.baseline)) {
    console.error('--baseline は new か existing')
    process.exit(2)
  }

  if (opt.selfTest) {
    console.log(`# 自己検査（スキーマ: ${schemaPath}）`)
    await selfTest(schemaSql)
  }

  const rec = makeRecorder(opt.quiet)
  const history = opt.parity || opt.baseline ? loadHistory() : null

  // --- 修正前の DB を再現して検査する（失敗するのが正しい） ---
  if (opt.baseline) {
    if (!history) {
      console.error('git から修正前のスキーマを取り出せませんでした')
      process.exit(2)
    }
    let db
    if (opt.baseline === 'new') {
      console.log(`# 修正前の schema.sql（${BASELINE_REV}）だけで作った DB を検査する`)
      db = await buildDb(history.baselineSchema, null)
    } else {
      console.log(`# 初版スキーマ（${INITIAL_SCHEMA_REV}）＋旧 migration ${history.oldMigrations.length} 本で作った DB を検査する（新 migration なし）`)
      db = await buildLegacyDb(history)
      await seed(db)
    }
    await runSuite(db, rec, `[修正前・${opt.baseline === 'new' ? '新規 DB' : '既存 DB'}] `)
    await db.close()
    finish(rec)
  }

  // --- スキーマを差し替える／わざと壊す（1 つの DB だけを検査） ---
  if (opt.schema || opt.sabotage) {
    console.log(`# スキーマ: ${schemaPath}`)
    if (opt.sabotage) console.log(`# わざと壊す: ${opt.sabotage} — ${SABOTAGES[opt.sabotage].label}`)
    let db
    try {
      db = await buildDb(schemaSql, opt.sabotage)
    } catch (e) {
      console.error(`スキーマまたは検査データを流せませんでした: ${e?.code ?? ''} ${e?.message ?? e}`)
      process.exit(1)
    }
    await runSuite(db, rec)
    await db.close()
    finish(rec)
  }

  // --- 通常の実行 ---
  console.log(`# スキーマ: ${schemaPath}`)
  console.log(`# migration: ${join(MIGRATIONS_DIR, NEW_MIGRATION)}`)
  await runParity(rec, schemaSql, migrationSql, history)

  const fresh = await buildDb(schemaSql, null)
  await runSuite(fresh, rec, '[新規 DB] ')
  await fresh.close()

  if (history) {
    const migrated = await buildLegacyDb(history)
    await migrated.exec(migrationSql)
    await seed(migrated)
    await runSuite(migrated, rec, '[既存 DB] ')
    await migrated.close()
  } else {
    rec.skip('[既存 DB] 役割ごとの検査', 'git から旧スキーマを取り出せない、または --no-parity')
  }

  finish(rec)
}

try {
  await main()
} catch (e) {
  console.error(`実行中にエラー: ${e?.code ?? ''} ${String(e?.message ?? e)}`)
  if (e?.where) console.error(String(e.where).split(/\r?\n/).slice(-3).join(' / '))
  process.exit(2)
}

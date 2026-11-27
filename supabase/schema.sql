-- =====================================================
-- 浦和カップ トーナメント管理システム - Supabase Schema
-- =====================================================
--
-- 新しい DB はこのファイル 1 本で作る（何度流しても同じ結果になるように書く）。
--
-- 構成:
--   1〜3   型・テーブル・循環参照の外部キー
--   共有ブロック（関数・トリガー・RLS・権限・インデックス）
--          ここは supabase/migrations/20261126120000_review_2026_11_fixes.sql と
--          一字一句同じ内容にする。supabase/tests/verify-rls.pglite.mjs が
--          両ファイルの一致と、できあがる DB の一致を検査する。
--   7      初期データ・Realtime 配信
--
-- テーブルや列を変えたら: (1) このファイルの CREATE TABLE、(2) 共有ブロックの
-- 「既存 DB との差分吸収」、(3) 既存 DB 向けの新しい migration、の 3 か所を直し、
-- 検証スクリプトを通すこと。

-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- =====================================================
-- 1. ENUM Types (Idempotent)
-- =====================================================

DO $$ BEGIN
    CREATE TYPE team_type AS ENUM ('local', 'invited');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE match_stage AS ENUM ('preliminary', 'semifinal', 'third_place', 'final', 'training');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE match_status AS ENUM ('scheduled', 'in_progress', 'completed', 'cancelled');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE match_result AS ENUM ('home_win', 'away_win', 'draw');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE approval_status AS ENUM ('pending', 'approved', 'rejected');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    CREATE TYPE user_role AS ENUM ('admin', 'venue_staff', 'viewer');
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

-- =====================================================
-- 2. Tables (Create IF NOT EXISTS)
-- =====================================================

-- 大会テーブル
CREATE TABLE IF NOT EXISTS tournaments (
    id SERIAL PRIMARY KEY,
    name VARCHAR(200) NOT NULL,
    short_name VARCHAR(100),
    edition INTEGER NOT NULL DEFAULT 1,
    year INTEGER NOT NULL,
    start_date DATE NOT NULL,
    end_date DATE NOT NULL,
    match_duration INTEGER NOT NULL DEFAULT 50,
    half_duration INTEGER NOT NULL DEFAULT 25,
    interval_minutes INTEGER NOT NULL DEFAULT 15,
    preliminary_start_time TIME DEFAULT '09:00',
    finals_start_time TIME DEFAULT '09:00',
    finals_match_duration INTEGER DEFAULT 60,
    finals_interval_minutes INTEGER DEFAULT 20,
    group_count INTEGER DEFAULT 4,
    teams_per_group INTEGER DEFAULT 4,
    advancing_teams INTEGER DEFAULT 1,
    qualification_rule VARCHAR(20) DEFAULT 'group_based',  -- 'group_based' or 'overall_ranking'
    sender_organization VARCHAR(100),
    sender_name VARCHAR(100),
    sender_contact VARCHAR(100),
    -- 新フォーマット対応カラム
    venue_count INTEGER DEFAULT 6,                         -- 会場数
    teams_per_venue INTEGER DEFAULT 4,                     -- 1会場のチーム数
    matches_per_team_per_day INTEGER DEFAULT 2,            -- 1日の試合数/チーム
    preliminary_days INTEGER DEFAULT 2,                    -- 予選日数
    b_match_slots INTEGER[] DEFAULT '{3, 6}',              -- B戦スロット（第何試合がB戦か）
    use_group_system BOOLEAN DEFAULT TRUE,                 -- グループ制使用フラグ（後方互換のためTRUE）
    -- 決勝トーナメント設定
    bracket_method VARCHAR(20) DEFAULT 'seed_order',       -- 組み合わせ方式: diagonal or seed_order
    -- 研修試合設定
    training_match_duration INTEGER DEFAULT 40,            -- 研修試合時間（分）
    training_interval_minutes INTEGER DEFAULT 5,           -- 研修試合間隔（分）
    training_matches_per_team INTEGER DEFAULT 2,           -- チームあたり試合数
    -- 対戦制約スコア
    match_constraint_scores JSONB DEFAULT '{"already_played":200,"same_league":100,"same_region":50,"local_teams":30,"consecutive_match":20}'::jsonb,
    -- 対戦回避・警告の設定（migration 20260119120000 と同じ）
    avoid_local_vs_local BOOLEAN DEFAULT FALSE,            -- 地元チーム同士の対戦を避ける
    avoid_same_region BOOLEAN DEFAULT FALSE,               -- 同一地域チームの対戦を避ける
    avoid_same_league BOOLEAN DEFAULT FALSE,               -- 同一リーグチームの対戦を避ける
    avoid_consecutive BOOLEAN DEFAULT TRUE,                -- 連戦を警告
    warn_daily_game_limit BOOLEAN DEFAULT TRUE,            -- 1日3試合以上を警告
    warn_total_game_limit BOOLEAN DEFAULT TRUE,            -- 2日間で5試合以上を警告
    region_master JSONB DEFAULT '[]'::jsonb,               -- 地域マスタ（JSON配列）
    league_master JSONB DEFAULT '[]'::jsonb,               -- リーグマスタ（JSON配列）
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- グループテーブル（複合主キー）
CREATE TABLE IF NOT EXISTS groups (
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    id VARCHAR(1) NOT NULL,
    name VARCHAR(50) NOT NULL,
    venue_id INTEGER,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    PRIMARY KEY (tournament_id, id)
);

-- 会場テーブル
CREATE TABLE IF NOT EXISTS venues (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    address VARCHAR(300),
    group_id VARCHAR(1),
    max_matches_per_day INTEGER NOT NULL DEFAULT 6,
    for_preliminary BOOLEAN NOT NULL DEFAULT TRUE,
    for_final_day BOOLEAN NOT NULL DEFAULT FALSE,
    is_finals_venue BOOLEAN NOT NULL DEFAULT FALSE,
    manager_team_id INTEGER,
    ground_name VARCHAR(100),                              -- グラウンド名（Day1）
    ground_name_day2 VARCHAR(100),                         -- グラウンド名（Day2、NULLならDay1と同じ）
    is_mixed_use BOOLEAN NOT NULL DEFAULT FALSE,           -- 混合会場（決勝T＋研修試合を同一会場で行う）
    finals_match_count INTEGER NOT NULL DEFAULT 1,         -- 混合会場での決勝T試合数
    notes VARCHAR(500),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    FOREIGN KEY (tournament_id, group_id) REFERENCES groups(tournament_id, id) ON DELETE SET NULL
);

-- リーグテーブル（制約設定用）
CREATE TABLE IF NOT EXISTS leagues (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    short_name VARCHAR(50),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tournament_id, name)
);

-- 地域テーブル（制約設定用）
CREATE TABLE IF NOT EXISTS regions (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    name VARCHAR(50) NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tournament_id, name)
);

-- チームテーブル
CREATE TABLE IF NOT EXISTS teams (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    short_name VARCHAR(50),
    team_type team_type NOT NULL DEFAULT 'invited',
    is_venue_host BOOLEAN NOT NULL DEFAULT FALSE,
    group_id VARCHAR(1),
    group_order INTEGER,
    prefecture VARCHAR(20),
    region VARCHAR(50),  -- 地域（制約チェック用）
    league_id INTEGER REFERENCES leagues(id) ON DELETE SET NULL,  -- リーグ（制約チェック用）
    notes VARCHAR(500),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    FOREIGN KEY (tournament_id, group_id) REFERENCES groups(tournament_id, id) ON DELETE SET NULL
);

-- ユーザープロファイルテーブル
CREATE TABLE IF NOT EXISTS profiles (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    username VARCHAR(50) UNIQUE NOT NULL,
    display_name VARCHAR(100) NOT NULL,
    email VARCHAR(255),
    role user_role NOT NULL DEFAULT 'viewer',
    venue_id INTEGER REFERENCES venues(id) ON DELETE SET NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 試合テーブル
CREATE TABLE IF NOT EXISTS matches (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    group_id VARCHAR(1),
    venue_id INTEGER NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
    home_team_id INTEGER REFERENCES teams(id) ON DELETE RESTRICT,
    away_team_id INTEGER REFERENCES teams(id) ON DELETE RESTRICT,
    match_date DATE NOT NULL,
    match_time TIME NOT NULL,
    match_order INTEGER NOT NULL,
    stage match_stage NOT NULL DEFAULT 'preliminary',
    status match_status NOT NULL DEFAULT 'scheduled',
    home_score_half1 INTEGER,
    home_score_half2 INTEGER,
    home_score_total INTEGER,
    away_score_half1 INTEGER,
    away_score_half2 INTEGER,
    away_score_total INTEGER,
    home_pk INTEGER,
    away_pk INTEGER,
    has_penalty_shootout BOOLEAN NOT NULL DEFAULT FALSE,
    result match_result,
    is_locked BOOLEAN NOT NULL DEFAULT FALSE,
    locked_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    locked_at TIMESTAMPTZ,
    entered_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    entered_at TIMESTAMPTZ,
    approval_status approval_status,
    approved_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    rejection_reason VARCHAR(500),
    notes VARCHAR(500),
    home_seed VARCHAR(10),
    away_seed VARCHAR(10),
    referee_main VARCHAR(100),
    referee_assistant VARCHAR(100),
    venue_manager VARCHAR(100),
    -- 新フォーマット対応カラム
    is_b_match BOOLEAN DEFAULT FALSE,                      -- B戦フラグ（順位計算から除外）
    match_day INTEGER,                                     -- 試合日（1 or 2）
    match_duration_minutes INTEGER,                        -- 試合時間（分）。NULL なら大会設定を使用
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    FOREIGN KEY (tournament_id, group_id) REFERENCES groups(tournament_id, id) ON DELETE SET NULL
);

-- 選手テーブル
CREATE TABLE IF NOT EXISTS players (
    id SERIAL PRIMARY KEY,
    team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    number INTEGER,
    name VARCHAR(100) NOT NULL,
    name_kana VARCHAR(100),
    grade INTEGER,
    position VARCHAR(20),
    is_captain BOOLEAN NOT NULL DEFAULT FALSE,
    notes VARCHAR(200),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 得点テーブル
CREATE TABLE IF NOT EXISTS goals (
    id SERIAL PRIMARY KEY,
    match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
    player_id INTEGER REFERENCES players(id) ON DELETE SET NULL,
    player_name VARCHAR(100) NOT NULL,
    jersey_number INTEGER,                                 -- 得点者の背番号
    minute INTEGER NOT NULL,
    half INTEGER NOT NULL,
    is_own_goal BOOLEAN NOT NULL DEFAULT FALSE,
    is_penalty BOOLEAN NOT NULL DEFAULT FALSE,
    assist_player_id INTEGER REFERENCES players(id) ON DELETE SET NULL,
    assist_player_name VARCHAR(100),
    assist_jersey_number INTEGER,
    notes VARCHAR(200),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 会場配置テーブル（新フォーマット対応: チームの会場・日別配置を管理）
CREATE TABLE IF NOT EXISTS venue_assignments (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    venue_id INTEGER NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    match_day INTEGER NOT NULL,                            -- 試合日（1 or 2）
    slot_order INTEGER NOT NULL,                           -- 会場内の順番（1, 2, 3, 4...）
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tournament_id, team_id, match_day)              -- 同一大会・同一チーム・同一日は1エントリのみ
);

-- 順位テーブル（1 大会 1 チーム 1 行。試合結果から DB が計算する。手で書かない）
CREATE TABLE IF NOT EXISTS standings (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    group_id VARCHAR(1),                                   -- NULL許可（新フォーマット: 全体順位表の場合）
    team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    rank INTEGER NOT NULL DEFAULT 0,
    played INTEGER NOT NULL DEFAULT 0,
    won INTEGER NOT NULL DEFAULT 0,
    drawn INTEGER NOT NULL DEFAULT 0,
    lost INTEGER NOT NULL DEFAULT 0,
    goals_for INTEGER NOT NULL DEFAULT 0,
    goals_against INTEGER NOT NULL DEFAULT 0,
    goal_difference INTEGER NOT NULL DEFAULT 0,
    points INTEGER NOT NULL DEFAULT 0,
    overall_rank INTEGER,  -- 総合順位（全グループ通しての順位）
    rank_reason VARCHAR(100),  -- 同率などの注記（NULL = 注記なし）
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    FOREIGN KEY (tournament_id, group_id) REFERENCES groups(tournament_id, id) ON DELETE CASCADE
);

-- 対戦除外ペアテーブル
CREATE TABLE IF NOT EXISTS exclusion_pairs (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    group_id VARCHAR(1) NOT NULL,
    team1_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    team2_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    FOREIGN KEY (tournament_id, group_id) REFERENCES groups(tournament_id, id) ON DELETE CASCADE
);

-- スタッフテーブル
CREATE TABLE IF NOT EXISTS staff (
    id SERIAL PRIMARY KEY,
    team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    role VARCHAR(50) NOT NULL,
    name VARCHAR(100) NOT NULL,
    name_kana VARCHAR(100),
    phone VARCHAR(30),
    email VARCHAR(255),
    notes VARCHAR(200),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ユニフォームテーブル
CREATE TABLE IF NOT EXISTS team_uniforms (
    id SERIAL PRIMARY KEY,
    team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    uniform_type VARCHAR(20) NOT NULL DEFAULT 'fp',
    color_primary VARCHAR(50),
    color_secondary VARCHAR(50),
    color_pants VARCHAR(50),
    color_socks VARCHAR(50),
    notes VARCHAR(200),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 大会設定テーブル
CREATE TABLE IF NOT EXISTS tournament_settings (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    match_duration INTEGER NOT NULL DEFAULT 20,
    break_duration INTEGER NOT NULL DEFAULT 5,
    points_for_win INTEGER NOT NULL DEFAULT 3,
    points_for_draw INTEGER NOT NULL DEFAULT 1,
    points_for_loss INTEGER NOT NULL DEFAULT 0,
    interval_minutes INTEGER DEFAULT 15,
    half_time_minutes INTEGER DEFAULT 5,
    preliminary_rounds INTEGER DEFAULT 5,
    tiebreaker_rules JSONB DEFAULT '["points", "goal_difference", "goals_scored", "head_to_head", "lottery"]',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tournament_id)
);

-- 会場スタッフテーブル
CREATE TABLE IF NOT EXISTS venue_staff (
    id SERIAL PRIMARY KEY,
    venue_id INTEGER NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    role VARCHAR(20) NOT NULL DEFAULT 'staff',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(venue_id, user_id)
);

-- 報告書発信元設定テーブル
CREATE TABLE IF NOT EXISTS sender_settings (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    sender_name VARCHAR(100),
    sender_title VARCHAR(100),
    sender_organization VARCHAR(100),
    recipient VARCHAR(200),
    contact VARCHAR(200),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(tournament_id)
);

-- 報告書受信者テーブル
CREATE TABLE IF NOT EXISTS report_recipients (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    email VARCHAR(255),
    fax VARCHAR(50),
    role VARCHAR(50),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    notes VARCHAR(500),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 優秀選手テーブル
CREATE TABLE IF NOT EXISTS outstanding_players (
    id SERIAL PRIMARY KEY,
    tournament_id INTEGER NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
    team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL,
    player_id INTEGER REFERENCES players(id) ON DELETE SET NULL,
    team_name VARCHAR(100),
    player_name VARCHAR(100) NOT NULL,
    player_number INTEGER,
    award_type VARCHAR(20) NOT NULL DEFAULT 'outstanding',
    display_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- =====================================================
-- 3. Circular Dependencies (Idempotent ALTERs)
-- =====================================================

DO $$ BEGIN
    ALTER TABLE groups ADD CONSTRAINT fk_groups_venue
        FOREIGN KEY (venue_id) REFERENCES venues(id) ON DELETE SET NULL;
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    ALTER TABLE venues ADD CONSTRAINT fk_venues_manager_team
        FOREIGN KEY (manager_team_id) REFERENCES teams(id) ON DELETE SET NULL;
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

-- >>> BEGIN SHARED BLOCK review-2026-11 (schema.sql と migration で同一。片方だけ直さない)
-- =====================================================
-- S1. 既存 DB との差分吸収
--     初版スキーマ以降に増えた列を、無ければ足す。新規 DB では何も起きない。
-- =====================================================

ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS preliminary_start_time TIME DEFAULT '09:00';
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS finals_start_time TIME DEFAULT '09:00';
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS finals_match_duration INTEGER DEFAULT 60;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS finals_interval_minutes INTEGER DEFAULT 20;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS qualification_rule VARCHAR(20) DEFAULT 'group_based';
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS venue_count INTEGER DEFAULT 6;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS teams_per_venue INTEGER DEFAULT 4;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS matches_per_team_per_day INTEGER DEFAULT 2;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS preliminary_days INTEGER DEFAULT 2;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS b_match_slots INTEGER[] DEFAULT '{3, 6}';
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS use_group_system BOOLEAN DEFAULT TRUE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS bracket_method VARCHAR(20) DEFAULT 'seed_order';
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS training_match_duration INTEGER DEFAULT 40;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS training_interval_minutes INTEGER DEFAULT 5;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS training_matches_per_team INTEGER DEFAULT 2;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS match_constraint_scores JSONB DEFAULT '{"already_played":200,"same_league":100,"same_region":50,"local_teams":30,"consecutive_match":20}'::jsonb;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS avoid_local_vs_local BOOLEAN DEFAULT FALSE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS avoid_same_region BOOLEAN DEFAULT FALSE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS avoid_same_league BOOLEAN DEFAULT FALSE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS avoid_consecutive BOOLEAN DEFAULT TRUE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS warn_daily_game_limit BOOLEAN DEFAULT TRUE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS warn_total_game_limit BOOLEAN DEFAULT TRUE;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS region_master JSONB DEFAULT '[]'::jsonb;
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS league_master JSONB DEFAULT '[]'::jsonb;

ALTER TABLE venues ADD COLUMN IF NOT EXISTS ground_name VARCHAR(100);
ALTER TABLE venues ADD COLUMN IF NOT EXISTS ground_name_day2 VARCHAR(100);
ALTER TABLE venues ADD COLUMN IF NOT EXISTS is_mixed_use BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE venues ADD COLUMN IF NOT EXISTS finals_match_count INTEGER NOT NULL DEFAULT 1;

ALTER TABLE teams ADD COLUMN IF NOT EXISTS region VARCHAR(50);
ALTER TABLE teams ADD COLUMN IF NOT EXISTS league_id INTEGER REFERENCES leagues(id) ON DELETE SET NULL;

ALTER TABLE matches ADD COLUMN IF NOT EXISTS is_b_match BOOLEAN DEFAULT FALSE;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS match_day INTEGER;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS match_duration_minutes INTEGER;

ALTER TABLE goals ADD COLUMN IF NOT EXISTS jersey_number INTEGER;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS assist_player_id INTEGER REFERENCES players(id) ON DELETE SET NULL;
ALTER TABLE goals ADD COLUMN IF NOT EXISTS assist_player_name VARCHAR(100);
ALTER TABLE goals ADD COLUMN IF NOT EXISTS assist_jersey_number INTEGER;

ALTER TABLE standings ADD COLUMN IF NOT EXISTS overall_rank INTEGER;
ALTER TABLE standings ADD COLUMN IF NOT EXISTS rank_reason VARCHAR(100);
ALTER TABLE standings ALTER COLUMN group_id DROP NOT NULL;

ALTER TABLE sender_settings ADD COLUMN IF NOT EXISTS sender_title VARCHAR(100);

ALTER TABLE outstanding_players ALTER COLUMN award_type SET DEFAULT 'outstanding';

-- 優秀選手: 賞の種類は mvp / outstanding のみ、最優秀選手は 1 大会 1 名
-- （既存データが条件を満たさないときは作らずに警告だけ出す。migration 全体は止めない）
DO $$ BEGIN
    ALTER TABLE outstanding_players
        ADD CONSTRAINT outstanding_players_award_type_check CHECK (award_type IN ('mvp', 'outstanding'));
EXCEPTION
    WHEN duplicate_object THEN null;
    WHEN check_violation THEN
        RAISE WARNING 'outstanding_players.award_type に mvp / outstanding 以外の値があるため、CHECK 制約を作成しませんでした';
END $$;

DO $$ BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS idx_outstanding_players_mvp_unique
        ON outstanding_players(tournament_id) WHERE award_type = 'mvp';
EXCEPTION
    WHEN unique_violation THEN
        RAISE WARNING '最優秀選手が複数登録されている大会があるため、一意インデックスを作成しませんでした';
END $$;

-- =====================================================
-- S2. 権限判定の関数
-- =====================================================

-- 管理者か（無効化されたアカウントは管理者として扱わない）
CREATE OR REPLACE FUNCTION is_admin()
RETURNS BOOLEAN AS $$
BEGIN
    RETURN EXISTS (
        SELECT 1 FROM profiles
        WHERE id = auth.uid() AND role = 'admin' AND is_active
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- 運営スタッフか（管理者または会場担当。無効化されたアカウントは除く）
CREATE OR REPLACE FUNCTION is_staff()
RETURNS BOOLEAN AS $$
BEGIN
    RETURN EXISTS (
        SELECT 1 FROM profiles
        WHERE id = auth.uid() AND role IN ('admin', 'venue_staff') AND is_active
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- その会場の試合結果を入力できるか（管理者、またはその会場の担当）
CREATE OR REPLACE FUNCTION can_edit_match(match_venue_id INTEGER)
RETURNS BOOLEAN AS $$
BEGIN
    RETURN EXISTS (
        SELECT 1 FROM profiles
        WHERE id = auth.uid()
        AND is_active
        AND (role = 'admin' OR (role = 'venue_staff' AND venue_id = match_venue_id))
    );
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

-- Supabase Auth にユーザーが作られたら、閲覧者（viewer）として profiles に登録する
CREATE OR REPLACE FUNCTION handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO profiles (id, username, display_name, email, role)
    VALUES (
        NEW.id,
        COALESCE(NEW.raw_user_meta_data->>'username', NEW.email),
        COALESCE(NEW.raw_user_meta_data->>'display_name', NEW.email),
        NEW.email,
        'viewer'
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- =====================================================
-- S3. 書き込みの歯止め（RLS は「どの行か」しか縛れないので、「どの列か」はトリガーで縛る）
-- =====================================================

-- profiles: 権限に関わる列（role / venue_id / is_active）は管理者だけが変えられる。
-- これが無いと、ログインできる人なら誰でも自分を admin にできる。
-- API 経由（anon / authenticated ロール）だけを縛り、SQL エディタや service_role は縛らない。
CREATE OR REPLACE FUNCTION guard_profile_update()
RETURNS TRIGGER AS $$
BEGIN
    IF current_user NOT IN ('anon', 'authenticated') OR is_admin() THEN
        RETURN NEW;
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.role IS DISTINCT FROM OLD.role
       OR NEW.venue_id IS DISTINCT FROM OLD.venue_id
       OR NEW.is_active IS DISTINCT FROM OLD.is_active THEN
        RAISE EXCEPTION '権限に関わる項目（role / venue_id / is_active）は管理者だけが変更できます'
            USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

-- matches: 管理者以外が API 経由で変えられるのは、結果入力に関わる列だけ。
-- 対戦カード・日時・ステージ・B戦フラグ・承認は管理者だけ。
-- （承認状態は「承認待ち（pending）に戻す」ことだけ許す）
-- 現在は会場担当に matches を直接 UPDATE させるポリシー自体が無い（S7 の (6)）ので、
-- これは「あとからポリシーを足してしまった」ときのための 2 つ目の歯止め。
CREATE OR REPLACE FUNCTION guard_match_update()
RETURNS TRIGGER AS $$
BEGIN
    IF current_user NOT IN ('anon', 'authenticated') OR is_admin() THEN
        RETURN NEW;
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tournament_id IS DISTINCT FROM OLD.tournament_id
       OR NEW.group_id IS DISTINCT FROM OLD.group_id
       OR NEW.venue_id IS DISTINCT FROM OLD.venue_id
       OR NEW.home_team_id IS DISTINCT FROM OLD.home_team_id
       OR NEW.away_team_id IS DISTINCT FROM OLD.away_team_id
       OR NEW.match_date IS DISTINCT FROM OLD.match_date
       OR NEW.match_time IS DISTINCT FROM OLD.match_time
       OR NEW.match_order IS DISTINCT FROM OLD.match_order
       OR NEW.stage IS DISTINCT FROM OLD.stage
       OR NEW.is_b_match IS DISTINCT FROM OLD.is_b_match
       OR NEW.match_day IS DISTINCT FROM OLD.match_day
       OR NEW.match_duration_minutes IS DISTINCT FROM OLD.match_duration_minutes
       OR NEW.home_seed IS DISTINCT FROM OLD.home_seed
       OR NEW.away_seed IS DISTINCT FROM OLD.away_seed
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
       OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
       OR (NEW.approval_status IS DISTINCT FROM OLD.approval_status
           AND NEW.approval_status IS DISTINCT FROM 'pending'::approval_status)
    THEN
        RAISE EXCEPTION '会場担当が変更できるのは試合結果（スコア・PK・状態・得点者）だけです。対戦カード・日時・承認は管理者が変更してください'
            USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

-- =====================================================
-- S4. 順位表（standings）— 試合結果から DB の中で計算する
--     ・対象は「予選・完了・A戦・承認済み（または承認フロー未使用）」で、スコアが入っている試合だけ
--     ・勝敗は合計スコアから決める（result 列は見ない）
--     ・1 大会 1 チーム 1 行（一意インデックスで保証）
--     ・matches / teams が変わったらトリガーで自動的に計算し直す
--     ・同じ大会の計算は 1 つずつ（アドバイザリロック）
-- =====================================================

-- 旧実装（ブラウザから全削除→全挿入）で入った重複行を整理してから一意インデックスを張る。
-- standings は導出データなので、このブロックの最後で全大会を計算し直す。
DELETE FROM standings a
 USING standings b
 WHERE a.tournament_id = b.tournament_id
   AND a.team_id = b.team_id
   AND a.id < b.id;

CREATE UNIQUE INDEX IF NOT EXISTS standings_tournament_team_key ON standings (tournament_id, team_id);

-- 内部用: 1 大会分の順位表を計算して standings に反映する（権限チェックなし。トリガーと下の公開関数から呼ぶ）
--
-- 区分: 大会が 1リーグ制（use_group_system = false）か、グループに属するチームが 1 つも無ければ
--       全チームを 1 つの表（group_id = NULL）にする。それ以外はチームの group_id ごとの表。
-- 順位: 勝点 → 得失点差 → 総得点。そこまで同じなら暫定でチーム ID の小さい順に並べ、
--       rank_reason に「同率（暫定順）」と記録する（同率の正式な決め方は大会規定で決める）。
CREATE OR REPLACE FUNCTION recalculate_standings_internal(p_tournament_id INTEGER)
RETURNS VOID AS $$
DECLARE
    v_single BOOLEAN;
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('urawacup.standings'), p_tournament_id);

    SELECT (t.use_group_system IS FALSE)
           OR NOT EXISTS (
               SELECT 1 FROM teams tm
                WHERE tm.tournament_id = t.id AND tm.group_id IS NOT NULL
           )
      INTO v_single
      FROM tournaments t
     WHERE t.id = p_tournament_id;

    IF v_single IS NULL THEN
        -- 大会が存在しない（削除済み）
        DELETE FROM standings WHERE tournament_id = p_tournament_id;
        RETURN;
    END IF;

    WITH member AS (
        SELECT tm.id AS team_id,
               CASE WHEN v_single THEN NULL ELSE tm.group_id END AS grp
          FROM teams tm
         WHERE tm.tournament_id = p_tournament_id
           AND (v_single OR tm.group_id IS NOT NULL)
    ),
    counted AS (
        -- 勝敗は合計スコアから決める。result 列は使わない（スコアと食い違っていても順位が狂わないように）。
        -- スコアが空（NULL）のまま「完了」になっている試合は数えない。
        SELECT m.home_team_id,
               m.away_team_id,
               m.home_score_total AS hs,
               m.away_score_total AS vs,
               CASE
                   WHEN m.home_score_total > m.away_score_total THEN 'home_win'
                   WHEN m.home_score_total < m.away_score_total THEN 'away_win'
                   ELSE 'draw'
               END AS res
          FROM matches m
          JOIN member h ON h.team_id = m.home_team_id
          JOIN member a ON a.team_id = m.away_team_id
         WHERE m.tournament_id = p_tournament_id
           AND m.stage = 'preliminary'
           AND m.status = 'completed'
           AND m.home_score_total IS NOT NULL
           AND m.away_score_total IS NOT NULL
           AND COALESCE(m.is_b_match, FALSE) = FALSE
           AND (m.approval_status IS NULL OR m.approval_status = 'approved')
           AND h.grp IS NOT DISTINCT FROM a.grp
    ),
    per_team AS (
        SELECT home_team_id AS team_id, hs AS gf, vs AS ga,
               (res = 'home_win')::int AS w, (res = 'draw')::int AS d, (res = 'away_win')::int AS l
          FROM counted
        UNION ALL
        SELECT away_team_id, vs, hs,
               (res = 'away_win')::int, (res = 'draw')::int, (res = 'home_win')::int
          FROM counted
    ),
    agg AS (
        SELECT mb.team_id,
               mb.grp,
               COUNT(pt.team_id)::int AS played,
               COALESCE(SUM(pt.w), 0)::int AS won,
               COALESCE(SUM(pt.d), 0)::int AS drawn,
               COALESCE(SUM(pt.l), 0)::int AS lost,
               COALESCE(SUM(pt.gf), 0)::int AS gf,
               COALESCE(SUM(pt.ga), 0)::int AS ga
          FROM member mb
          LEFT JOIN per_team pt ON pt.team_id = mb.team_id
         GROUP BY mb.team_id, mb.grp
    ),
    scored AS (
        SELECT agg.*, (agg.gf - agg.ga) AS gd, (agg.won * 3 + agg.drawn) AS pts
          FROM agg
    ),
    ranked AS (
        SELECT s.*,
               ROW_NUMBER() OVER (PARTITION BY s.grp ORDER BY s.pts DESC, s.gd DESC, s.gf DESC, s.team_id)::int AS rnk,
               COUNT(*) OVER (PARTITION BY s.grp, s.pts, s.gd, s.gf) AS tie_size
          FROM scored s
    ),
    overall AS (
        SELECT r.team_id,
               ROW_NUMBER() OVER (ORDER BY r.pts DESC, r.gd DESC, r.gf DESC, r.grp NULLS FIRST, r.rnk, r.team_id)::int AS orank
          FROM ranked r
         WHERE r.played > 0
    ),
    upserted AS (
        INSERT INTO standings AS st (
            tournament_id, group_id, team_id, rank, played, won, drawn, lost,
            goals_for, goals_against, goal_difference, points, overall_rank, rank_reason, updated_at
        )
        SELECT p_tournament_id, r.grp, r.team_id, r.rnk, r.played, r.won, r.drawn, r.lost,
               r.gf, r.ga, r.gd, r.pts, o.orank,
               CASE WHEN r.played > 0 AND r.tie_size > 1 THEN '同率（暫定順）' END,
               NOW()
          FROM ranked r
          LEFT JOIN overall o ON o.team_id = r.team_id
        ON CONFLICT (tournament_id, team_id) DO UPDATE
           SET group_id = EXCLUDED.group_id,
               rank = EXCLUDED.rank,
               played = EXCLUDED.played,
               won = EXCLUDED.won,
               drawn = EXCLUDED.drawn,
               lost = EXCLUDED.lost,
               goals_for = EXCLUDED.goals_for,
               goals_against = EXCLUDED.goals_against,
               goal_difference = EXCLUDED.goal_difference,
               points = EXCLUDED.points,
               overall_rank = EXCLUDED.overall_rank,
               rank_reason = EXCLUDED.rank_reason,
               updated_at = NOW()
         WHERE (st.group_id, st.rank, st.played, st.won, st.drawn, st.lost,
                st.goals_for, st.goals_against, st.goal_difference, st.points, st.overall_rank, st.rank_reason)
               IS DISTINCT FROM
               (EXCLUDED.group_id, EXCLUDED.rank, EXCLUDED.played, EXCLUDED.won, EXCLUDED.drawn, EXCLUDED.lost,
                EXCLUDED.goals_for, EXCLUDED.goals_against, EXCLUDED.goal_difference, EXCLUDED.points,
                EXCLUDED.overall_rank, EXCLUDED.rank_reason)
        RETURNING st.team_id
    )
    DELETE FROM standings s
     WHERE s.tournament_id = p_tournament_id
       AND NOT EXISTS (SELECT 1 FROM member mb WHERE mb.team_id = s.team_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- 公開用: 画面の「再計算」から呼ぶ。管理者・会場担当のみ。
CREATE OR REPLACE FUNCTION recalculate_standings(p_tournament_id INTEGER)
RETURNS VOID AS $$
BEGIN
    IF NOT is_staff() THEN
        RAISE EXCEPTION '順位表の再計算は管理者・会場担当だけが実行できます' USING ERRCODE = '42501';
    END IF;
    PERFORM recalculate_standings_internal(p_tournament_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- matches が変わったら、関係する大会の順位表を計算し直す（文単位。72 試合の一括挿入でも 1 回）
CREATE OR REPLACE FUNCTION trg_matches_refresh_standings()
RETURNS TRIGGER AS $$
DECLARE
    v_tid INTEGER;
BEGIN
    IF TG_OP = 'INSERT' THEN
        FOR v_tid IN SELECT DISTINCT tournament_id FROM new_rows LOOP
            PERFORM recalculate_standings_internal(v_tid);
        END LOOP;
    ELSIF TG_OP = 'DELETE' THEN
        FOR v_tid IN SELECT DISTINCT tournament_id FROM old_rows LOOP
            PERFORM recalculate_standings_internal(v_tid);
        END LOOP;
    ELSE
        -- UPDATE: 順位に関係する列が変わった試合があるときだけ（ロックや時刻の変更では計算しない）
        FOR v_tid IN
            SELECT DISTINCT x.tournament_id
              FROM (
                    SELECT o.tournament_id AS old_tid, n.tournament_id AS new_tid
                      FROM old_rows o
                      JOIN new_rows n ON n.id = o.id
                     WHERE (o.tournament_id, o.stage, o.status, o.is_b_match, o.approval_status,
                            o.home_team_id, o.away_team_id, o.home_score_total, o.away_score_total, o.result)
                           IS DISTINCT FROM
                           (n.tournament_id, n.stage, n.status, n.is_b_match, n.approval_status,
                            n.home_team_id, n.away_team_id, n.home_score_total, n.away_score_total, n.result)
                   ) c
             CROSS JOIN LATERAL (VALUES (c.old_tid), (c.new_tid)) AS x(tournament_id)
        LOOP
            PERFORM recalculate_standings_internal(v_tid);
        END LOOP;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- teams が増減した／グループが変わったら、関係する大会の順位表を計算し直す
CREATE OR REPLACE FUNCTION trg_teams_refresh_standings()
RETURNS TRIGGER AS $$
DECLARE
    v_tid INTEGER;
BEGIN
    IF TG_OP = 'INSERT' THEN
        FOR v_tid IN SELECT DISTINCT tournament_id FROM new_rows LOOP
            PERFORM recalculate_standings_internal(v_tid);
        END LOOP;
    ELSIF TG_OP = 'DELETE' THEN
        FOR v_tid IN SELECT DISTINCT tournament_id FROM old_rows LOOP
            PERFORM recalculate_standings_internal(v_tid);
        END LOOP;
    ELSE
        FOR v_tid IN
            SELECT DISTINCT x.tournament_id
              FROM (
                    SELECT o.tournament_id AS old_tid, n.tournament_id AS new_tid
                      FROM old_rows o
                      JOIN new_rows n ON n.id = o.id
                     WHERE (o.tournament_id, o.group_id) IS DISTINCT FROM (n.tournament_id, n.group_id)
                   ) c
             CROSS JOIN LATERAL (VALUES (c.old_tid), (c.new_tid)) AS x(tournament_id)
        LOOP
            PERFORM recalculate_standings_internal(v_tid);
        END LOOP;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- 大会の形式（グループ制 / 1リーグ制）が切り替わったら計算し直す
CREATE OR REPLACE FUNCTION trg_tournaments_refresh_standings()
RETURNS TRIGGER AS $$
BEGIN
    PERFORM recalculate_standings_internal(NEW.id);
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- =====================================================
-- S5. 画面から呼ぶ関数（1 回の呼び出し = 1 トランザクション）
-- =====================================================

-- 試合結果の保存: スコア・PK・得点者・入力者/時刻を 1 トランザクションで保存する。
--   p_result: { home_score_half1, home_score_half2, away_score_half1, away_score_half2,
--               has_penalty_shootout, home_pk, away_pk, status }
--   p_goals : NULL なら得点者には触れない。配列なら得点者を丸ごと置き換える（空配列 = 得点者なし）。
--             要素 { team_id, player_id, player_name, jersey_number, minute, half, is_own_goal, is_penalty,
--                    assist_player_id, assist_player_name, assist_jersey_number }
--   p_expected_updated_at: 画面を開いた時点の updated_at。食い違えば「他の端末で更新済み」として拒否する。
--                          NULL なら検査しない。
-- 承認: 管理者以外が保存したとき、承認状態が空（承認フロー未使用）でなければ「承認待ち」に戻し、
--       承認者・承認時刻を消す（承認済みの試合を書き換えたら、もう一度承認が要る）。
--       管理者が保存したときは承認状態を変えない。
-- 順位表は matches のトリガーが同じトランザクションの中で更新する。
CREATE OR REPLACE FUNCTION save_match_result(
    p_match_id INTEGER,
    p_result JSONB,
    p_goals JSONB DEFAULT NULL,
    p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS matches AS $$
DECLARE
    v_match matches%ROWTYPE;
    v_h1 INTEGER;
    v_h2 INTEGER;
    v_a1 INTEGER;
    v_a2 INTEGER;
    v_home_total INTEGER;
    v_away_total INTEGER;
    v_has_pk BOOLEAN;
    v_home_pk INTEGER;
    v_away_pk INTEGER;
    v_status match_status;
    v_result match_result;
    v_requeue BOOLEAN;
BEGIN
    SELECT * INTO v_match FROM matches WHERE id = p_match_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION '試合が見つかりません（id=%）', p_match_id USING ERRCODE = 'P0002';
    END IF;

    IF NOT can_edit_match(v_match.venue_id) THEN
        RAISE EXCEPTION 'この試合の結果を入力する権限がありません（担当会場の試合だけ入力できます）'
            USING ERRCODE = '42501';
    END IF;

    IF p_expected_updated_at IS NOT NULL AND v_match.updated_at IS DISTINCT FROM p_expected_updated_at THEN
        RAISE EXCEPTION '他の端末でこの試合が更新されています。一覧を読み込み直してから入力してください'
            USING ERRCODE = 'UC002';
    END IF;

    IF v_match.home_team_id IS NULL OR v_match.away_team_id IS NULL THEN
        RAISE EXCEPTION '対戦チームが決まっていない試合には結果を入力できません' USING ERRCODE = '22023';
    END IF;

    v_h1 := (p_result->>'home_score_half1')::INTEGER;
    v_h2 := (p_result->>'home_score_half2')::INTEGER;
    v_a1 := (p_result->>'away_score_half1')::INTEGER;
    v_a2 := (p_result->>'away_score_half2')::INTEGER;
    IF v_h1 IS NULL OR v_h2 IS NULL OR v_a1 IS NULL OR v_a2 IS NULL
       OR v_h1 < 0 OR v_h2 < 0 OR v_a1 < 0 OR v_a2 < 0 THEN
        RAISE EXCEPTION '前半・後半のスコアは 0 以上の数で入力してください' USING ERRCODE = '22023';
    END IF;
    v_home_total := v_h1 + v_h2;
    v_away_total := v_a1 + v_a2;

    v_has_pk := COALESCE((p_result->>'has_penalty_shootout')::BOOLEAN, FALSE);
    IF v_has_pk THEN
        IF v_home_total <> v_away_total THEN
            RAISE EXCEPTION 'PK戦は前後半の合計が同点のときだけ入力できます' USING ERRCODE = '22023';
        END IF;
        v_home_pk := (p_result->>'home_pk')::INTEGER;
        v_away_pk := (p_result->>'away_pk')::INTEGER;
        IF v_home_pk IS NULL OR v_away_pk IS NULL OR v_home_pk < 0 OR v_away_pk < 0 THEN
            RAISE EXCEPTION 'PK戦のスコアを 0 以上の数で入力してください' USING ERRCODE = '22023';
        END IF;
        IF v_home_pk = v_away_pk THEN
            RAISE EXCEPTION 'PK戦のスコアが同数です。勝敗が決まるスコアを入力してください' USING ERRCODE = '22023';
        END IF;
    END IF;

    v_status := COALESCE(NULLIF(p_result->>'status', ''), 'completed')::match_status;
    v_requeue := v_match.approval_status IS NOT NULL AND NOT is_admin();
    v_result := CASE
        WHEN v_home_total > v_away_total THEN 'home_win'
        WHEN v_home_total < v_away_total THEN 'away_win'
        ELSE 'draw'
    END::match_result;

    UPDATE matches
       SET home_score_half1 = v_h1,
           home_score_half2 = v_h2,
           home_score_total = v_home_total,
           away_score_half1 = v_a1,
           away_score_half2 = v_a2,
           away_score_total = v_away_total,
           has_penalty_shootout = v_has_pk,
           home_pk = CASE WHEN v_has_pk THEN v_home_pk END,
           away_pk = CASE WHEN v_has_pk THEN v_away_pk END,
           result = v_result,
           status = v_status,
           entered_by = COALESCE(auth.uid(), entered_by),
           entered_at = NOW(),
           approval_status = CASE WHEN v_requeue THEN 'pending'::approval_status ELSE approval_status END,
           approved_by = CASE WHEN v_requeue THEN NULL ELSE approved_by END,
           approved_at = CASE WHEN v_requeue THEN NULL ELSE approved_at END
     WHERE id = p_match_id
     RETURNING * INTO v_match;

    IF p_goals IS NOT NULL THEN
        IF jsonb_typeof(p_goals) <> 'array' THEN
            RAISE EXCEPTION '得点者は配列で指定してください' USING ERRCODE = '22023';
        END IF;
        IF EXISTS (
            SELECT 1
              FROM jsonb_array_elements(p_goals) AS g
             WHERE (g->>'team_id') IS NULL
                OR (g->>'team_id')::INTEGER NOT IN (v_match.home_team_id, v_match.away_team_id)
        ) THEN
            RAISE EXCEPTION '得点者のチームが、この試合の対戦チームではありません' USING ERRCODE = '22023';
        END IF;

        DELETE FROM goals WHERE match_id = p_match_id;

        INSERT INTO goals (
            match_id, team_id, player_id, player_name, jersey_number, minute, half,
            is_own_goal, is_penalty, assist_player_id, assist_player_name, assist_jersey_number
        )
        SELECT p_match_id,
               (g->>'team_id')::INTEGER,
               (g->>'player_id')::INTEGER,
               COALESCE(g->>'player_name', ''),
               (g->>'jersey_number')::INTEGER,
               COALESCE((g->>'minute')::INTEGER, 0),
               COALESCE((g->>'half')::INTEGER, 1),
               COALESCE((g->>'is_own_goal')::BOOLEAN, FALSE),
               COALESCE((g->>'is_penalty')::BOOLEAN, FALSE),
               (g->>'assist_player_id')::INTEGER,
               NULLIF(g->>'assist_player_name', ''),
               (g->>'assist_jersey_number')::INTEGER
          FROM jsonb_array_elements(p_goals) WITH ORDINALITY AS t(g, ord)
         ORDER BY t.ord;
    END IF;

    RETURN v_match;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- 試合結果のリセット: スコア・PK・得点者を消して「未入力」に戻す（1 トランザクション）
--   p_expected_updated_at: 画面を開いた時点の updated_at。食い違えば「他の端末で更新済み」として拒否する
--                          （SQLSTATE UC002）。NULL なら検査しない。
--   承認: 保存と同じ。管理者以外がリセットしたとき、承認状態が空でなければ「承認待ち」に戻す。
-- 引数を増やしたので、引数 1 つの旧版が残っていれば消す（同名で引数違いの関数が並ぶと API から呼べない）。
DROP FUNCTION IF EXISTS reset_match_result(INTEGER);
CREATE OR REPLACE FUNCTION reset_match_result(
    p_match_id INTEGER,
    p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS matches AS $$
DECLARE
    v_match matches%ROWTYPE;
    v_requeue BOOLEAN;
BEGIN
    SELECT * INTO v_match FROM matches WHERE id = p_match_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION '試合が見つかりません（id=%）', p_match_id USING ERRCODE = 'P0002';
    END IF;
    IF NOT can_edit_match(v_match.venue_id) THEN
        RAISE EXCEPTION 'この試合の結果を変更する権限がありません（担当会場の試合だけ変更できます）'
            USING ERRCODE = '42501';
    END IF;
    IF p_expected_updated_at IS NOT NULL AND v_match.updated_at IS DISTINCT FROM p_expected_updated_at THEN
        RAISE EXCEPTION '他の端末でこの試合が更新されています。一覧を読み込み直してから操作してください'
            USING ERRCODE = 'UC002';
    END IF;

    v_requeue := v_match.approval_status IS NOT NULL AND NOT is_admin();

    DELETE FROM goals WHERE match_id = p_match_id;

    UPDATE matches
       SET status = 'scheduled',
           home_score_half1 = NULL, home_score_half2 = NULL, home_score_total = NULL,
           away_score_half1 = NULL, away_score_half2 = NULL, away_score_total = NULL,
           home_pk = NULL, away_pk = NULL, has_penalty_shootout = FALSE,
           result = NULL,
           entered_by = NULL, entered_at = NULL,
           approval_status = CASE WHEN v_requeue THEN 'pending'::approval_status ELSE approval_status END,
           approved_by = CASE WHEN v_requeue THEN NULL ELSE approved_by END,
           approved_at = CASE WHEN v_requeue THEN NULL ELSE approved_at END
     WHERE id = p_match_id
     RETURNING * INTO v_match;

    RETURN v_match;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- 内部用: 結果が入っている試合の数（置換の前に「消してよいか」を確かめるため）
CREATE OR REPLACE FUNCTION count_matches_with_results(p_tournament_id INTEGER, p_stages match_stage[])
RETURNS INTEGER AS $$
    SELECT COUNT(*)::INTEGER
      FROM matches m
     WHERE m.tournament_id = p_tournament_id
       AND m.stage = ANY (p_stages)
       AND (
            m.status IN ('in_progress', 'completed')
            OR m.home_score_total IS NOT NULL
            OR m.away_score_total IS NOT NULL
            OR EXISTS (SELECT 1 FROM goals g WHERE g.match_id = m.id)
       );
$$ LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- 予選日程の置換: 会場配置（任意）と予選の全試合を 1 トランザクションで入れ替える。管理者のみ。
--   p_matches    : 置換後の試合の配列（空は不可）。要素 { group_id, venue_id, home_team_id, away_team_id,
--                  match_date, match_time, match_order, is_b_match, match_day, notes, home_seed, away_seed }
--   p_assignments: NULL なら会場配置には触れない。配列なら大会の会場配置を丸ごと置き換える。
--                  要素 { venue_id, team_id, match_day, slot_order }
--   p_force      : 結果が入力済みの予選試合があるとき、true でなければ何も変えずに拒否する（SQLSTATE UC001）。
-- 途中で 1 件でも失敗すれば全部が元に戻る（半端に残らない）。
CREATE OR REPLACE FUNCTION replace_preliminary_schedule(
    p_tournament_id INTEGER,
    p_matches JSONB,
    p_assignments JSONB DEFAULT NULL,
    p_force BOOLEAN DEFAULT FALSE
)
RETURNS JSONB AS $$
DECLARE
    v_with_results INTEGER;
    v_deleted INTEGER;
    v_inserted INTEGER;
    v_assignments INTEGER := 0;
BEGIN
    IF NOT is_admin() THEN
        RAISE EXCEPTION '日程の置換は管理者だけが実行できます' USING ERRCODE = '42501';
    END IF;
    IF p_matches IS NULL OR jsonb_typeof(p_matches) <> 'array' OR jsonb_array_length(p_matches) = 0 THEN
        RAISE EXCEPTION '置換後の試合がありません。日程は変更していません' USING ERRCODE = '22023';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('urawacup.schedule'), p_tournament_id);

    IF NOT EXISTS (SELECT 1 FROM tournaments WHERE id = p_tournament_id) THEN
        RAISE EXCEPTION '大会が見つかりません（id=%）', p_tournament_id USING ERRCODE = 'P0002';
    END IF;

    -- 入れ替える試合を先に行ロックする。結果を保存中の端末があればその完了を待ち、
    -- 「数えた後・消す前」に結果が入って黙って消える、ということが起きないようにする。
    PERFORM 1 FROM matches
      WHERE tournament_id = p_tournament_id AND stage = 'preliminary'
      ORDER BY id
        FOR UPDATE;

    v_with_results := count_matches_with_results(p_tournament_id, ARRAY['preliminary']::match_stage[]);
    IF v_with_results > 0 AND NOT COALESCE(p_force, FALSE) THEN
        RAISE EXCEPTION '結果が入力済みの予選試合が % 件あります。置換すると、その結果と得点者は削除されます', v_with_results
            USING ERRCODE = 'UC001', DETAIL = v_with_results::TEXT, HINT = 'results_exist';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM jsonb_to_recordset(p_matches) AS x(venue_id INTEGER, home_team_id INTEGER, away_team_id INTEGER)
         WHERE x.venue_id IS NULL
            OR NOT EXISTS (SELECT 1 FROM venues v WHERE v.id = x.venue_id AND v.tournament_id = p_tournament_id)
            OR (x.home_team_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.id = x.home_team_id AND t.tournament_id = p_tournament_id))
            OR (x.away_team_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.id = x.away_team_id AND t.tournament_id = p_tournament_id))
    ) THEN
        RAISE EXCEPTION '置換後の試合に、この大会に属さない会場またはチームが含まれています。日程は変更していません'
            USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM jsonb_to_recordset(p_matches) AS x(home_team_id INTEGER, away_team_id INTEGER)
         WHERE x.home_team_id IS NOT NULL AND x.home_team_id = x.away_team_id
    ) THEN
        RAISE EXCEPTION '置換後の試合に、ホームとアウェイが同じチームの試合が含まれています。日程は変更していません'
            USING ERRCODE = '22023';
    END IF;

    IF p_assignments IS NOT NULL THEN
        IF jsonb_typeof(p_assignments) <> 'array' THEN
            RAISE EXCEPTION '会場配置は配列で指定してください' USING ERRCODE = '22023';
        END IF;
        DELETE FROM venue_assignments WHERE tournament_id = p_tournament_id;
        INSERT INTO venue_assignments (tournament_id, venue_id, team_id, match_day, slot_order)
        SELECT p_tournament_id, x.venue_id, x.team_id, x.match_day, x.slot_order
          FROM jsonb_to_recordset(p_assignments)
               AS x(venue_id INTEGER, team_id INTEGER, match_day INTEGER, slot_order INTEGER);
        GET DIAGNOSTICS v_assignments = ROW_COUNT;
    END IF;

    DELETE FROM matches WHERE tournament_id = p_tournament_id AND stage = 'preliminary';
    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    INSERT INTO matches (
        tournament_id, group_id, venue_id, home_team_id, away_team_id,
        match_date, match_time, match_order, stage, status, is_b_match, match_day, notes, home_seed, away_seed
    )
    SELECT p_tournament_id, x.group_id, x.venue_id, x.home_team_id, x.away_team_id,
           x.match_date, x.match_time, x.match_order, 'preliminary', 'scheduled',
           COALESCE(x.is_b_match, FALSE), x.match_day, x.notes, x.home_seed, x.away_seed
      FROM jsonb_to_recordset(p_matches)
           AS x(group_id VARCHAR, venue_id INTEGER, home_team_id INTEGER, away_team_id INTEGER,
                match_date DATE, match_time TIME, match_order INTEGER, is_b_match BOOLEAN,
                match_day INTEGER, notes VARCHAR, home_seed VARCHAR, away_seed VARCHAR);
    GET DIAGNOSTICS v_inserted = ROW_COUNT;

    RETURN jsonb_build_object(
        'deleted', v_deleted,
        'inserted', v_inserted,
        'assignments', v_assignments,
        'results_discarded', v_with_results
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- 最終日の日程の置換: 指定したステージ（準決勝・3位決定戦・決勝・研修試合）の試合を
-- 1 トランザクションで入れ替える。管理者のみ。予選は replace_preliminary_schedule を使う。
--   p_stages : 入れ替えるステージ。例 '{semifinal,third_place,final,training}'
--   p_matches: 置換後の試合の配列（空配列 = そのステージの試合を無くす）。各要素の stage は p_stages に含まれること。
--   p_force  : 結果が入力済みの試合が含まれるとき、true でなければ何も変えずに拒否する（SQLSTATE UC001）。
CREATE OR REPLACE FUNCTION replace_stage_matches(
    p_tournament_id INTEGER,
    p_stages TEXT[],
    p_matches JSONB,
    p_force BOOLEAN DEFAULT FALSE
)
RETURNS JSONB AS $$
DECLARE
    v_stages match_stage[];
    v_with_results INTEGER;
    v_deleted INTEGER;
    v_inserted INTEGER;
BEGIN
    IF NOT is_admin() THEN
        RAISE EXCEPTION '日程の置換は管理者だけが実行できます' USING ERRCODE = '42501';
    END IF;
    IF p_stages IS NULL OR array_length(p_stages, 1) IS NULL THEN
        RAISE EXCEPTION '入れ替えるステージを指定してください' USING ERRCODE = '22023';
    END IF;
    IF NOT (p_stages <@ ARRAY['semifinal', 'third_place', 'final', 'training']) THEN
        RAISE EXCEPTION 'この関数で入れ替えられるのは 準決勝・3位決定戦・決勝・研修試合 だけです' USING ERRCODE = '22023';
    END IF;
    v_stages := p_stages::match_stage[];
    IF p_matches IS NULL OR jsonb_typeof(p_matches) <> 'array' THEN
        RAISE EXCEPTION '置換後の試合は配列で指定してください' USING ERRCODE = '22023';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('urawacup.schedule'), p_tournament_id);

    IF NOT EXISTS (SELECT 1 FROM tournaments WHERE id = p_tournament_id) THEN
        RAISE EXCEPTION '大会が見つかりません（id=%）', p_tournament_id USING ERRCODE = 'P0002';
    END IF;

    -- 入れ替える試合を先に行ロックする（理由は replace_preliminary_schedule と同じ）
    PERFORM 1 FROM matches
      WHERE tournament_id = p_tournament_id AND stage = ANY (v_stages)
      ORDER BY id
        FOR UPDATE;

    v_with_results := count_matches_with_results(p_tournament_id, v_stages);
    IF v_with_results > 0 AND NOT COALESCE(p_force, FALSE) THEN
        RAISE EXCEPTION '結果が入力済みの試合が % 件あります。置換すると、その結果と得点者は削除されます', v_with_results
            USING ERRCODE = 'UC001', DETAIL = v_with_results::TEXT, HINT = 'results_exist';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM jsonb_to_recordset(p_matches)
               AS x(stage TEXT, venue_id INTEGER, home_team_id INTEGER, away_team_id INTEGER)
         WHERE x.stage IS NULL
            OR NOT (x.stage = ANY (p_stages))
            OR x.venue_id IS NULL
            OR NOT EXISTS (SELECT 1 FROM venues v WHERE v.id = x.venue_id AND v.tournament_id = p_tournament_id)
            OR (x.home_team_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.id = x.home_team_id AND t.tournament_id = p_tournament_id))
            OR (x.away_team_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM teams t WHERE t.id = x.away_team_id AND t.tournament_id = p_tournament_id))
    ) THEN
        RAISE EXCEPTION '置換後の試合に、指定外のステージ、またはこの大会に属さない会場・チームが含まれています。日程は変更していません'
            USING ERRCODE = '22023';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM jsonb_to_recordset(p_matches) AS x(home_team_id INTEGER, away_team_id INTEGER)
         WHERE x.home_team_id IS NOT NULL AND x.home_team_id = x.away_team_id
    ) THEN
        RAISE EXCEPTION '置換後の試合に、ホームとアウェイが同じチームの試合が含まれています。日程は変更していません'
            USING ERRCODE = '22023';
    END IF;

    DELETE FROM matches WHERE tournament_id = p_tournament_id AND stage = ANY (v_stages);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    INSERT INTO matches (
        tournament_id, group_id, venue_id, home_team_id, away_team_id,
        match_date, match_time, match_order, stage, status, is_b_match, match_day, notes, home_seed, away_seed
    )
    SELECT p_tournament_id, x.group_id, x.venue_id, x.home_team_id, x.away_team_id,
           x.match_date, x.match_time, x.match_order, x.stage::match_stage, 'scheduled',
           COALESCE(x.is_b_match, FALSE), x.match_day, x.notes, x.home_seed, x.away_seed
      FROM jsonb_to_recordset(p_matches)
           AS x(group_id VARCHAR, venue_id INTEGER, home_team_id INTEGER, away_team_id INTEGER,
                match_date DATE, match_time TIME, match_order INTEGER, stage TEXT, is_b_match BOOLEAN,
                match_day INTEGER, notes VARCHAR, home_seed VARCHAR, away_seed VARCHAR);
    GET DIAGNOSTICS v_inserted = ROW_COUNT;

    RETURN jsonb_build_object(
        'deleted', v_deleted,
        'inserted', v_inserted,
        'results_discarded', v_with_results
    );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- =====================================================
-- S6. Triggers (Drop & Recreate for Idempotency)
-- =====================================================

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_tournaments_updated_at ON tournaments;
    CREATE TRIGGER update_tournaments_updated_at BEFORE UPDATE ON tournaments
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_groups_updated_at ON groups;
    CREATE TRIGGER update_groups_updated_at BEFORE UPDATE ON groups
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_venues_updated_at ON venues;
    CREATE TRIGGER update_venues_updated_at BEFORE UPDATE ON venues
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_leagues_updated_at ON leagues;
    CREATE TRIGGER update_leagues_updated_at BEFORE UPDATE ON leagues
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_teams_updated_at ON teams;
    CREATE TRIGGER update_teams_updated_at BEFORE UPDATE ON teams
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_profiles_updated_at ON profiles;
    CREATE TRIGGER update_profiles_updated_at BEFORE UPDATE ON profiles
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_matches_updated_at ON matches;
    CREATE TRIGGER update_matches_updated_at BEFORE UPDATE ON matches
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_players_updated_at ON players;
    CREATE TRIGGER update_players_updated_at BEFORE UPDATE ON players
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_goals_updated_at ON goals;
    CREATE TRIGGER update_goals_updated_at BEFORE UPDATE ON goals
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_staff_updated_at ON staff;
    CREATE TRIGGER update_staff_updated_at BEFORE UPDATE ON staff
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_team_uniforms_updated_at ON team_uniforms;
    CREATE TRIGGER update_team_uniforms_updated_at BEFORE UPDATE ON team_uniforms
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_tournament_settings_updated_at ON tournament_settings;
    CREATE TRIGGER update_tournament_settings_updated_at BEFORE UPDATE ON tournament_settings
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_venue_staff_updated_at ON venue_staff;
    CREATE TRIGGER update_venue_staff_updated_at BEFORE UPDATE ON venue_staff
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    -- 旧 migration（20260110120000）が作った同じ役割のトリガーと、その専用関数は外す（二重に動かさない）
    DROP TRIGGER IF EXISTS sender_settings_updated_at_trigger ON sender_settings;
    DROP FUNCTION IF EXISTS update_sender_settings_updated_at();
    DROP TRIGGER IF EXISTS update_sender_settings_updated_at ON sender_settings;
    CREATE TRIGGER update_sender_settings_updated_at BEFORE UPDATE ON sender_settings
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_report_recipients_updated_at ON report_recipients;
    CREATE TRIGGER update_report_recipients_updated_at BEFORE UPDATE ON report_recipients
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_outstanding_players_updated_at ON outstanding_players;
    CREATE TRIGGER update_outstanding_players_updated_at BEFORE UPDATE ON outstanding_players
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS update_venue_assignments_updated_at ON venue_assignments;
    CREATE TRIGGER update_venue_assignments_updated_at BEFORE UPDATE ON venue_assignments
        FOR EACH ROW EXECUTE FUNCTION update_updated_at();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
    CREATE TRIGGER on_auth_user_created
        AFTER INSERT ON auth.users
        FOR EACH ROW EXECUTE FUNCTION handle_new_user();
END $$;

-- 書き込みの歯止め
DO $$ BEGIN
    DROP TRIGGER IF EXISTS guard_profile_update ON profiles;
    CREATE TRIGGER guard_profile_update BEFORE UPDATE ON profiles
        FOR EACH ROW EXECUTE FUNCTION guard_profile_update();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS guard_match_update ON matches;
    CREATE TRIGGER guard_match_update BEFORE UPDATE ON matches
        FOR EACH ROW EXECUTE FUNCTION guard_match_update();
END $$;

-- 順位表の自動更新
DO $$ BEGIN
    DROP TRIGGER IF EXISTS matches_refresh_standings_ins ON matches;
    CREATE TRIGGER matches_refresh_standings_ins AFTER INSERT ON matches
        REFERENCING NEW TABLE AS new_rows
        FOR EACH STATEMENT EXECUTE FUNCTION trg_matches_refresh_standings();

    DROP TRIGGER IF EXISTS matches_refresh_standings_upd ON matches;
    CREATE TRIGGER matches_refresh_standings_upd AFTER UPDATE ON matches
        REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
        FOR EACH STATEMENT EXECUTE FUNCTION trg_matches_refresh_standings();

    DROP TRIGGER IF EXISTS matches_refresh_standings_del ON matches;
    CREATE TRIGGER matches_refresh_standings_del AFTER DELETE ON matches
        REFERENCING OLD TABLE AS old_rows
        FOR EACH STATEMENT EXECUTE FUNCTION trg_matches_refresh_standings();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS teams_refresh_standings_ins ON teams;
    CREATE TRIGGER teams_refresh_standings_ins AFTER INSERT ON teams
        REFERENCING NEW TABLE AS new_rows
        FOR EACH STATEMENT EXECUTE FUNCTION trg_teams_refresh_standings();

    DROP TRIGGER IF EXISTS teams_refresh_standings_upd ON teams;
    CREATE TRIGGER teams_refresh_standings_upd AFTER UPDATE ON teams
        REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
        FOR EACH STATEMENT EXECUTE FUNCTION trg_teams_refresh_standings();

    DROP TRIGGER IF EXISTS teams_refresh_standings_del ON teams;
    CREATE TRIGGER teams_refresh_standings_del AFTER DELETE ON teams
        REFERENCING OLD TABLE AS old_rows
        FOR EACH STATEMENT EXECUTE FUNCTION trg_teams_refresh_standings();
END $$;

DO $$ BEGIN
    DROP TRIGGER IF EXISTS tournaments_refresh_standings ON tournaments;
    CREATE TRIGGER tournaments_refresh_standings AFTER UPDATE OF use_group_system ON tournaments
        FOR EACH ROW
        WHEN (OLD.use_group_system IS DISTINCT FROM NEW.use_group_system)
        EXECUTE FUNCTION trg_tournaments_refresh_standings();
END $$;

-- =====================================================
-- S7. RLS Policies
--     既存のポリシーは名前を問わず全部落としてから作り直す
--     （古い migration が作った緩いポリシーを残さないため）
-- =====================================================

ALTER TABLE tournaments ENABLE ROW LEVEL SECURITY;
ALTER TABLE groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE venues ENABLE ROW LEVEL SECURITY;
ALTER TABLE leagues ENABLE ROW LEVEL SECURITY;
ALTER TABLE regions ENABLE ROW LEVEL SECURITY;
ALTER TABLE teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE players ENABLE ROW LEVEL SECURITY;
ALTER TABLE goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE venue_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE standings ENABLE ROW LEVEL SECURITY;
ALTER TABLE exclusion_pairs ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff ENABLE ROW LEVEL SECURITY;
ALTER TABLE team_uniforms ENABLE ROW LEVEL SECURITY;
ALTER TABLE tournament_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE venue_staff ENABLE ROW LEVEL SECURITY;
ALTER TABLE sender_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_recipients ENABLE ROW LEVEL SECURITY;
ALTER TABLE outstanding_players ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT schemaname, tablename, policyname
          FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename IN (
               'tournaments', 'groups', 'venues', 'leagues', 'regions', 'teams', 'profiles',
               'matches', 'players', 'goals', 'venue_assignments', 'standings', 'exclusion_pairs',
               'staff', 'team_uniforms', 'tournament_settings', 'venue_staff', 'sender_settings',
               'report_recipients', 'outstanding_players'
           )
    LOOP
        EXECUTE format('DROP POLICY %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
    END LOOP;
END $$;

-- (1) 誰でも読める（公開ページが使う。連絡先・個人情報を含まないテーブルだけ）
CREATE POLICY "Public read access" ON tournaments FOR SELECT USING (true);
CREATE POLICY "Public read access" ON groups FOR SELECT USING (true);
CREATE POLICY "Public read access" ON venues FOR SELECT USING (true);
CREATE POLICY "Public read access" ON leagues FOR SELECT USING (true);
CREATE POLICY "Public read access" ON regions FOR SELECT USING (true);
CREATE POLICY "Public read access" ON teams FOR SELECT USING (true);
CREATE POLICY "Public read access" ON matches FOR SELECT USING (true);
CREATE POLICY "Public read access" ON goals FOR SELECT USING (true);
CREATE POLICY "Public read access" ON standings FOR SELECT USING (true);
CREATE POLICY "Public read access" ON team_uniforms FOR SELECT USING (true);
CREATE POLICY "Public read access" ON tournament_settings FOR SELECT USING (true);
CREATE POLICY "Public read access" ON outstanding_players FOR SELECT USING (true);
CREATE POLICY "Public read access" ON venue_assignments FOR SELECT USING (true);

-- (2) 運営スタッフ（管理者・会場担当）だけが読める: 選手名簿（氏名・ふりがな・学年）
CREATE POLICY "Staff read access" ON players FOR SELECT USING ((SELECT is_staff()));

-- (3) 管理者だけが読める: 連絡先を含むテーブル
--     staff（監督等の電話・メール）/ report_recipients（送付先のメール・FAX）/
--     sender_settings（発信者の連絡先）/ venue_staff（会場担当の割り当て）/ exclusion_pairs
--     → 読み取り用のポリシーは作らず、下の "Admin full access" だけにする

-- (4) profiles: 自分の行だけ読める・直せる（管理者は全員分を読める）。
--     権限に関わる列は guard_profile_update トリガーが守る。
CREATE POLICY "Users can view own profile" ON profiles FOR SELECT USING ((SELECT auth.uid()) = id);
CREATE POLICY "Admins can view all profiles" ON profiles FOR SELECT USING ((SELECT is_admin()));
CREATE POLICY "Users can update own profile" ON profiles FOR UPDATE
    USING ((SELECT auth.uid()) = id) WITH CHECK ((SELECT auth.uid()) = id);

-- (5) 管理者は全操作可
CREATE POLICY "Admin full access" ON tournaments FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON groups FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON venues FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON leagues FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON regions FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON teams FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON matches FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON players FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON goals FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON venue_assignments FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON standings FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON exclusion_pairs FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON staff FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON team_uniforms FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON tournament_settings FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON venue_staff FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON sender_settings FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON report_recipients FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));
CREATE POLICY "Admin full access" ON outstanding_players FOR ALL USING ((SELECT is_admin())) WITH CHECK ((SELECT is_admin()));

-- (6) 会場担当: matches / goals を直接書くポリシーは作らない。
--     結果の保存・リセットは DB 関数（save_match_result / reset_match_result）だけで行う。
--     関数の中で「担当会場か」「PK は同点のときだけ」「得点者はその試合のチームか」などを確かめており、
--     テーブルを直接書けると、その検査を素通りできてしまうため。
--     画面（結果入力）は関数しか使っていない。

-- =====================================================
-- S8. 関数の実行権限
--     Supabase は public スキーマの関数を anon にも実行可能にするので、明示的に絞る。
--     （関数の中でも権限を確かめているが、二重に守る）
-- =====================================================

REVOKE ALL ON FUNCTION recalculate_standings_internal(INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION count_matches_with_results(INTEGER, match_stage[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION trg_matches_refresh_standings() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION trg_teams_refresh_standings() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION trg_tournaments_refresh_standings() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION recalculate_standings(INTEGER) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION save_match_result(INTEGER, JSONB, JSONB, TIMESTAMPTZ) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION reset_match_result(INTEGER, TIMESTAMPTZ) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION replace_preliminary_schedule(INTEGER, JSONB, JSONB, BOOLEAN) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION replace_stage_matches(INTEGER, TEXT[], JSONB, BOOLEAN) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION recalculate_standings(INTEGER) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION save_match_result(INTEGER, JSONB, JSONB, TIMESTAMPTZ) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION reset_match_result(INTEGER, TIMESTAMPTZ) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION replace_preliminary_schedule(INTEGER, JSONB, JSONB, BOOLEAN) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION replace_stage_matches(INTEGER, TEXT[], JSONB, BOOLEAN) TO authenticated, service_role;

-- RLS のポリシーから呼ぶ判定関数は、API のどのロールからも実行できる必要がある
GRANT EXECUTE ON FUNCTION is_admin() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION is_staff() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION can_edit_match(INTEGER) TO anon, authenticated, service_role;

-- =====================================================
-- S9. Indexes
-- =====================================================

-- tournament_settings indexes
CREATE INDEX IF NOT EXISTS idx_tournament_settings_tournament_id ON tournament_settings(tournament_id);

-- venue_staff indexes
CREATE INDEX IF NOT EXISTS idx_venue_staff_venue_id ON venue_staff(venue_id);
CREATE INDEX IF NOT EXISTS idx_venue_staff_user_id ON venue_staff(user_id);

-- sender_settings indexes
CREATE INDEX IF NOT EXISTS idx_sender_settings_tournament_id ON sender_settings(tournament_id);

-- report_recipients indexes
CREATE INDEX IF NOT EXISTS idx_report_recipients_tournament_id ON report_recipients(tournament_id);
CREATE INDEX IF NOT EXISTS idx_report_recipients_is_active ON report_recipients(is_active);

-- outstanding_players indexes
CREATE INDEX IF NOT EXISTS idx_outstanding_players_tournament_id ON outstanding_players(tournament_id);
CREATE INDEX IF NOT EXISTS idx_outstanding_players_team_id ON outstanding_players(team_id);
CREATE INDEX IF NOT EXISTS idx_outstanding_players_player_id ON outstanding_players(player_id);
CREATE INDEX IF NOT EXISTS idx_outstanding_players_award_type ON outstanding_players(award_type);
CREATE INDEX IF NOT EXISTS idx_outstanding_players_display_order ON outstanding_players(display_order);

-- venue_assignments indexes
CREATE INDEX IF NOT EXISTS idx_venue_assignments_tournament_id ON venue_assignments(tournament_id);
CREATE INDEX IF NOT EXISTS idx_venue_assignments_venue_id ON venue_assignments(venue_id);
CREATE INDEX IF NOT EXISTS idx_venue_assignments_team_id ON venue_assignments(team_id);
CREATE INDEX IF NOT EXISTS idx_venue_assignments_match_day ON venue_assignments(match_day);
CREATE INDEX IF NOT EXISTS idx_venue_assignments_tournament_match_day ON venue_assignments(tournament_id, match_day);
CREATE INDEX IF NOT EXISTS idx_venue_assignments_venue_match_day ON venue_assignments(venue_id, match_day);

-- matches indexes for new format columns
CREATE INDEX IF NOT EXISTS idx_matches_is_b_match ON matches(is_b_match);
CREATE INDEX IF NOT EXISTS idx_matches_match_day ON matches(match_day);
CREATE INDEX IF NOT EXISTS idx_matches_tournament_match_day ON matches(tournament_id, match_day);
CREATE INDEX IF NOT EXISTS idx_matches_tournament_is_b_match ON matches(tournament_id, is_b_match);
CREATE INDEX IF NOT EXISTS idx_matches_tournament_stage ON matches(tournament_id, stage);

-- tournaments indexes for new format columns
CREATE INDEX IF NOT EXISTS idx_tournaments_use_group_system ON tournaments(use_group_system);

-- teams / leagues / regions / standings（旧 migration 20260113120000・20260113130000 と同じ）
CREATE INDEX IF NOT EXISTS idx_teams_region ON teams(region);
CREATE INDEX IF NOT EXISTS idx_teams_league_id ON teams(league_id);
CREATE INDEX IF NOT EXISTS idx_leagues_tournament_id ON leagues(tournament_id);
CREATE INDEX IF NOT EXISTS idx_regions_tournament_id ON regions(tournament_id);
CREATE INDEX IF NOT EXISTS idx_standings_overall_rank ON standings(tournament_id, overall_rank)
    WHERE overall_rank IS NOT NULL;

-- =====================================================
-- S10. 順位表を全大会ぶん計算し直す（新規 DB では大会が無いので何も起きない）
-- =====================================================

DO $$
DECLARE
    v_tid INTEGER;
BEGIN
    FOR v_tid IN SELECT id FROM tournaments ORDER BY id LOOP
        PERFORM recalculate_standings_internal(v_tid);
    END LOOP;
END $$;
-- <<< END SHARED BLOCK review-2026-11

-- =====================================================
-- 7. Initial Data (Idempotent Insert)
-- =====================================================

INSERT INTO tournaments (id, name, short_name, edition, year, start_date, end_date)
VALUES (1, '第1回 浦和カップ', '浦和カップ', 1, 2025, '2025-08-01', '2025-08-03')
ON CONFLICT (id) DO NOTHING;

INSERT INTO groups (tournament_id, id, name) VALUES
(1, 'A', 'グループA'),
(1, 'B', 'グループB'),
(1, 'C', 'グループC'),
(1, 'D', 'グループD')
ON CONFLICT (tournament_id, id) DO NOTHING;

-- Publication (Idempotent)
DO $$ BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE matches;
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE goals;
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
    ALTER PUBLICATION supabase_realtime ADD TABLE standings;
EXCEPTION
    WHEN duplicate_object THEN null;
END $$;

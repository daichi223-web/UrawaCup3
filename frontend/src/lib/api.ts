/**
 * Supabase API Layer
 * FastAPIバックエンドの代わりにSupabaseを直接使用
 */

import { supabase } from './supabase'
import type {
  Tournament, Team, Match, Goal,
  Venue, Player,
} from './database.types'
import {
  normalizeTeamName,
  normalizePlayerName,
  normalizeVenueName,
  normalizeJerseyNumber,
} from '@/utils/normalize'
import { getErrorMessage } from '@/utils/errorHandler'
import { toAppError } from './dbErrors'
import {
  validateId,
  validateTeamInput,
} from '@/utils/validation'
import {
  ensureValidSession,
  withRateLimitProtection,
} from '@/utils/apiGuard'
import type { RealtimeChannel, RealtimePostgresChangesPayload, Session, AuthChangeEvent } from '@supabase/supabase-js'

// Type for tournament query results
interface TournamentRow {
  id: number
  name: string
  short_name?: string | null
  start_date: string
  end_date: string
  year: number
  edition: number
  match_duration: number
  half_duration: number
  interval_minutes: number
  preliminary_start_time?: string | null
  finals_start_time?: string | null
  finals_match_duration?: number | null
  finals_interval_minutes?: number | null
  group_count?: number | null
  teams_per_group?: number | null
  advancing_teams?: number | null
  sender_organization?: string | null
  sender_name?: string | null
  sender_contact?: string | null
  created_at: string
  updated_at: string
}

// Type for group query results
interface GroupRow {
  id: string
  name: string
  tournament_id: number
}

// Type for team query results
interface TeamRow {
  id: number
  name: string
  tournament_id: number
  [key: string]: unknown
}

// 更新用の部分的なフィールド型
type TournamentUpdateFields = Pick<Tournament, 'name' | 'short_name' | 'start_date' | 'end_date' | 'year' | 'edition'>

// 得点クエリ結果の型（チーム結合含む）
interface GoalWithTeam {
  player_name: string
  team_id: number
  team: { name: string } | null
}

/**
 * Supabaseエラーを日本語メッセージ付きエラーに変換
 */
function handleSupabaseError(error: unknown): never {
  const message = getErrorMessage(error)
  throw new Error(message)
}

// ============================================
// Tournaments API
// ============================================

export const tournamentsApi = {
  async getAll() {
    const { data: rawData, error } = await supabase
      .from('tournaments')
      .select('*')
      .order('year', { ascending: false })
    if (error) handleSupabaseError(error)

    const data = rawData as TournamentRow[] | null
    // snake_case → camelCase 正規化
    return data?.map(t => ({
      ...t,
      shortName: t.short_name,
      startDate: t.start_date,
      endDate: t.end_date,
      matchDuration: t.match_duration,
      halfDuration: t.half_duration,
      intervalMinutes: t.interval_minutes,
      preliminaryStartTime: t.preliminary_start_time,
      finalsStartTime: t.finals_start_time,
      finalsMatchDuration: t.finals_match_duration,
      finalsIntervalMinutes: t.finals_interval_minutes,
      groupCount: t.group_count,
      teamsPerGroup: t.teams_per_group,
      advancingTeams: t.advancing_teams,
      senderOrganization: t.sender_organization,
      senderName: t.sender_name,
      senderContact: t.sender_contact,
      createdAt: t.created_at,
      updatedAt: t.updated_at,
    })) ?? []
  },

  async getById(id: number) {
    const { data: rawData, error } = await supabase
      .from('tournaments')
      .select('*')
      .eq('id', id)
      .single()
    if (error) handleSupabaseError(error)

    const data = rawData as TournamentRow | null
    // snake_case → camelCase 正規化
    return data ? {
      ...data,
      shortName: data.short_name,
      startDate: data.start_date,
      endDate: data.end_date,
      matchDuration: data.match_duration,
      halfDuration: data.half_duration,
      intervalMinutes: data.interval_minutes,
      preliminaryStartTime: data.preliminary_start_time,
      finalsStartTime: data.finals_start_time,
      finalsMatchDuration: data.finals_match_duration,
      finalsIntervalMinutes: data.finals_interval_minutes,
      groupCount: data.group_count,
      teamsPerGroup: data.teams_per_group,
      advancingTeams: data.advancing_teams,
      senderOrganization: data.sender_organization,
      senderName: data.sender_name,
      senderContact: data.sender_contact,
      createdAt: data.created_at,
      updatedAt: data.updated_at,
    } : null
  },

  async update(id: number, updates: Partial<Tournament>) {
    // 400対策: IDバリデーション
    validateId(id, '大会ID')

    // 401対策: セッション確認
    await ensureValidSession()

    // 許可されたフィールドのみを抽出
    const allowedFields = ['name', 'short_name', 'start_date', 'end_date', 'year', 'edition'] as const
    const sanitizedUpdates: Partial<TournamentUpdateFields> = {}
    for (const key of allowedFields) {
      if (key in updates && updates[key as keyof Tournament] !== undefined) {
        (sanitizedUpdates as Record<string, unknown>)[key] = updates[key as keyof Tournament]
      }
    }

    if (Object.keys(sanitizedUpdates).length === 0) {
      throw new Error('更新するフィールドがありません')
    }

    const { data, error } = await supabase
      .from('tournaments')
      .update(sanitizedUpdates as never)
      .eq('id', id)
      .select()
      .single()
    if (error) handleSupabaseError(error)
    return data
  },
}

// ============================================
// Teams API
// ============================================

export const teamsApi = {
  async getAll(tournamentId: number) {
    // 400対策: IDバリデーション
    validateId(tournamentId, '大会ID')

    const { data, error } = await supabase
      .from('teams')
      .select('*')
      .eq('tournament_id', tournamentId)
      .order('group_id')
      .order('group_order')
    if (error) handleSupabaseError(error)
    return { teams: data || [], total: data?.length || 0 }
  },

  async getById(id: number) {
    // 400対策: IDバリデーション
    validateId(id, 'チームID')

    const { data, error } = await supabase
      .from('teams')
      .select('*')
      .eq('id', id)
      .single()
    if (error) handleSupabaseError(error)
    return data
  },

  async create(team: Omit<Team, 'id' | 'created_at' | 'updated_at'>) {
    // 401対策: セッション確認
    await ensureValidSession()

    // 400対策: 入力バリデーション
    validateTeamInput({
      name: team.name,
      tournament_id: team.tournament_id,
      team_type: team.team_type,
    })

    // 全角半角正規化
    const normalizedTeam = {
      ...team,
      name: team.name ? normalizeTeamName(team.name) : team.name,
      short_name: team.short_name ? normalizeTeamName(team.short_name) : team.short_name,
    }

    // 402対策: レート制限付き実行
    return withRateLimitProtection(async () => {
      const { data, error } = await supabase
        .from('teams')
        .insert(normalizedTeam as never)
        .select()
        .single()
      if (error) handleSupabaseError(error)
      return data
    })
  },

  async update(id: number, updates: Partial<Team>) {
    // 401対策: セッション確認
    await ensureValidSession()

    // 400対策: IDバリデーション
    validateId(id, 'チームID')

    // 全角半角正規化
    const normalizedUpdates = { ...updates }
    if (normalizedUpdates.name) {
      normalizedUpdates.name = normalizeTeamName(normalizedUpdates.name)
    }
    if (normalizedUpdates.short_name) {
      normalizedUpdates.short_name = normalizeTeamName(normalizedUpdates.short_name)
    }

    // 402対策: レート制限付き実行
    return withRateLimitProtection(async () => {
      const { data, error } = await supabase
        .from('teams')
        .update(normalizedUpdates as never)
        .eq('id', id)
        .select()
        .single()
      if (error) handleSupabaseError(error)
      return data
    })
  },

  async delete(id: number) {
    // 401対策: セッション確認
    await ensureValidSession()

    // 400対策: IDバリデーション
    validateId(id, 'チームID')

    const { error } = await supabase
      .from('teams')
      .delete()
      .eq('id', id)
    if (error) handleSupabaseError(error)
  },

  // 一括削除前のバリデーション（試合・得点データの存在チェック）
  async validateDeleteAll(tournamentId: number): Promise<{ canDelete: boolean; matchCount: number; goalCount: number }> {
    await ensureValidSession()

    // 大会のチームIDを取得
    const { data: teamsData } = await supabase
      .from('teams')
      .select('id')
      .eq('tournament_id', tournamentId)

    const teams = teamsData as TeamRow[] | null
    if (!teams || teams.length === 0) {
      return { canDelete: true, matchCount: 0, goalCount: 0 }
    }

    const teamIds = teams.map(t => t.id)

    // 試合データのチェック
    const { count: matchCount } = await supabase
      .from('matches')
      .select('id', { count: 'exact', head: true })
      .eq('tournament_id', tournamentId)

    // 得点データのチェック
    const { count: goalCount } = await supabase
      .from('goals')
      .select('id', { count: 'exact', head: true })
      .in('team_id', teamIds)

    return {
      canDelete: (matchCount || 0) === 0 && (goalCount || 0) === 0,
      matchCount: matchCount || 0,
      goalCount: goalCount || 0,
    }
  },

  // 大会の試合・得点データを一括削除
  async deleteRelatedData(tournamentId: number) {
    await ensureValidSession()
    validateId(tournamentId, '大会ID')

    // 得点データ削除（試合経由）
    const { data: matches } = await supabase
      .from('matches')
      .select('id')
      .eq('tournament_id', tournamentId)

    if (matches && matches.length > 0) {
      const matchIds = matches.map((m: { id: number }) => m.id)
      const { error: goalsError } = await supabase
        .from('goals')
        .delete()
        .in('match_id', matchIds)
      if (goalsError) handleSupabaseError(goalsError)
    }

    // 順位データ削除
    const { error: standingsError } = await supabase
      .from('standings')
      .delete()
      .eq('tournament_id', tournamentId)
    if (standingsError) handleSupabaseError(standingsError)

    // 試合データ削除
    const { error: matchesError } = await supabase
      .from('matches')
      .delete()
      .eq('tournament_id', tournamentId)
    if (matchesError) handleSupabaseError(matchesError)
  },

  // 全チーム一括削除
  async deleteAll(tournamentId: number) {
    await ensureValidSession()
    validateId(tournamentId, '大会ID')

    // 削除前バリデーション
    const validation = await this.validateDeleteAll(tournamentId)
    if (!validation.canDelete) {
      throw new Error(
        `削除できません: ${validation.matchCount}件の試合、${validation.goalCount}件の得点データが存在します。先に試合データを削除してください。`
      )
    }

    const { error } = await supabase
      .from('teams')
      .delete()
      .eq('tournament_id', tournamentId)

    if (error) handleSupabaseError(error)
  },
}

// ============================================
// Matches API
// ============================================

export const matchesApi = {
  async getAll(tournamentId: number, options?: { groupId?: string; status?: string }) {
    let query = supabase
      .from('matches')
      .select(`
        *,
        home_team:teams!matches_home_team_id_fkey(*),
        away_team:teams!matches_away_team_id_fkey(*),
        venue:venues(*)
      `)
      .eq('tournament_id', tournamentId)
      .order('match_date')
      .order('match_time')

    if (options?.groupId) {
      query = query.eq('group_id', options.groupId)
    }
    if (options?.status) {
      query = query.eq('status', options.status)
    }

    const { data, error } = await query
    if (error) handleSupabaseError(error)
    return { matches: data || [], total: data?.length || 0 }
  },

  async getById(id: number) {
    const { data, error } = await supabase
      .from('matches')
      .select(`
        *,
        home_team:teams!matches_home_team_id_fkey(*),
        away_team:teams!matches_away_team_id_fkey(*),
        venue:venues(*),
        goals(*)
      `)
      .eq('id', id)
      .single()
    if (error) handleSupabaseError(error)
    return data
  },

  async update(id: number, updates: Partial<Match>) {
    const { data, error } = await supabase
      .from('matches')
      .update(updates as never)
      .eq('id', id)
      .select()
      .single()
    if (error) handleSupabaseError(error)
    return data
  },

  /**
   * 試合結果の保存（DB 関数 save_match_result を 1 回呼ぶ）。
   * スコア・PK・得点者・入力者/時刻の記録・順位表の更新が、DB の中の 1 トランザクションで行われる。
   * 合計点と勝敗（result）は DB 側で計算する。
   *
   * @param goals 省略（undefined）なら得点者には触れない。配列なら丸ごと置き換える。
   * @param expectedUpdatedAt 画面を開いた時点の updated_at。他の端末が先に更新していたら拒否される。
   */
  async updateScore(
    id: number,
    score: {
      home_score_half1?: number
      home_score_half2?: number
      away_score_half1?: number
      away_score_half2?: number
      has_penalty_shootout?: boolean
      home_pk?: number | null
      away_pk?: number | null
      status?: string
    },
    goals?: Array<Record<string, unknown>>,
    expectedUpdatedAt?: string | null
  ) {
    const hasPk = score.has_penalty_shootout === true
    const { data, error } = await supabase.rpc('save_match_result' as never, {
      p_match_id: id,
      p_result: {
        home_score_half1: score.home_score_half1 ?? 0,
        home_score_half2: score.home_score_half2 ?? 0,
        away_score_half1: score.away_score_half1 ?? 0,
        away_score_half2: score.away_score_half2 ?? 0,
        has_penalty_shootout: hasPk,
        home_pk: hasPk ? score.home_pk ?? null : null,
        away_pk: hasPk ? score.away_pk ?? null : null,
        status: score.status ?? 'completed',
      },
      p_goals: goals ?? null,
      p_expected_updated_at: expectedUpdatedAt || null,
    } as never)
    if (error) throw toAppError(error, '試合結果の保存に失敗しました')
    return data as unknown as Match
  },
}

// ============================================
// Goals API
// ============================================

export const goalsApi = {
  async getByMatch(matchId: number) {
    const { data, error } = await supabase
      .from('goals')
      .select('*, team:teams(*), player:players(*)')
      .eq('match_id', matchId)
      .order('half')
      .order('minute')
    if (error) handleSupabaseError(error)
    return data
  },

  async create(goal: Omit<Goal, 'id' | 'created_at' | 'updated_at'>) {
    const { data, error } = await supabase
      .from('goals')
      .insert(goal as never)
      .select()
      .single()
    if (error) handleSupabaseError(error)
    return data
  },

  async delete(id: number) {
    const { error } = await supabase
      .from('goals')
      .delete()
      .eq('id', id)
    if (error) handleSupabaseError(error)
  },
}

// ============================================
// Standings API
// ============================================

export const standingsApi = {
  async getByGroup(tournamentId: number) {
    const { data: groupsData, error: groupsError } = await supabase
      .from('groups')
      .select('*')
      .eq('tournament_id', tournamentId)
      .order('id')

    if (groupsError) throw groupsError

    const groups = groupsData as GroupRow[] | null

    const result = []
    for (const group of groups || []) {
      const { data: standings, error } = await supabase
        .from('standings')
        .select('*, team:teams(*)')
        .eq('tournament_id', tournamentId)
        .eq('group_id', group.id)
        .order('rank')

      if (error) handleSupabaseError(error)

      // 順位表が空の場合は空配列を返す（試合入力前は順位表示しない）
      // 以前はチームから暫定順位を生成していたが、総合順位に影響するため削除
      if (!standings || standings.length === 0) {
        result.push({
          groupId: group.id,
          groupName: group.name,
          standings: []
        })
      } else {
        result.push({
          groupId: group.id,
          groupName: group.name,
          standings: standings
        })
      }
    }
    return result
  },

  async getTopScorers(_tournamentId: number, limit = 20) {
    const { data, error } = await supabase
      .from('goals')
      .select(`
        player_name,
        team_id,
        team:teams(name)
      `)
      .eq('is_own_goal', false)

    if (error) handleSupabaseError(error)

    // 得点者ごとに集計
    const scorerMap = new Map<string, { name: string; teamId: number; teamName: string; goals: number }>()

    for (const goal of data as GoalWithTeam[]) {
      const key = `${goal.team_id}-${goal.player_name}`
      if (scorerMap.has(key)) {
        scorerMap.get(key)!.goals++
      } else {
        scorerMap.set(key, {
          name: goal.player_name,
          teamId: goal.team_id,
          teamName: goal.team?.name || '',
          goals: 1
        })
      }
    }

    // ソートしてランキング作成
    const sorted = Array.from(scorerMap.values())
      .sort((a, b) => b.goals - a.goals)
      .slice(0, limit)
      .map((scorer, index) => ({
        rank: index + 1,
        scorerName: scorer.name,
        teamId: scorer.teamId,
        teamName: scorer.teamName,
        goals: scorer.goals
      }))

    return sorted
  },

  /**
   * 順位表の再計算（DB 関数 recalculate_standings を呼ぶ）。
   *
   * 計算は DB の中で行う（supabase/schema.sql の共有ブロック S4）:
   *   ・対象は「予選・完了・A戦・承認済み（または承認フロー未使用）」の試合だけ
   *   ・1 大会 1 チーム 1 行。同時に呼ばれても 1 つずつ計算する
   * 通常は matches / teams のトリガーが自動で計算するので、この関数は
   * 「手動で再計算」するときの入口として残している。
   *
   * 以前はブラウザが standings を全削除→全挿入していたため、会場担当では RLS で失敗し、
   * 同時入力で行が重複し、決勝T・研修試合の結果が予選順位に混ざった（R-04 / R-05 / R-06）。
   *
   * @param _groupId 互換のために残している。大会単位でまとめて計算するので使わない。
   */
  async recalculate(tournamentId: number, _groupId?: string): Promise<void> {
    const { error } = await supabase.rpc('recalculate_standings' as never, {
      p_tournament_id: tournamentId,
    } as never)
    if (error) throw toAppError(error, '順位表の再計算に失敗しました')
  }
}

// ============================================
// Venues API
// ============================================

export const venuesApi = {
  async getAll(tournamentId: number) {
    const { data, error } = await supabase
      .from('venues')
      .select('*')
      .eq('tournament_id', tournamentId)
      .order('name')
    if (error) handleSupabaseError(error)
    return data
  },

  async create(venue: Omit<Venue, 'id' | 'created_at' | 'updated_at'>) {
    // 全角半角正規化
    const normalizedVenue = {
      ...venue,
      name: venue.name ? normalizeVenueName(venue.name) : venue.name,
      address: venue.address ? normalizeVenueName(venue.address) : venue.address,
    }
    const { data, error } = await supabase
      .from('venues')
      .insert(normalizedVenue as never)
      .select()
      .single()
    if (error) handleSupabaseError(error)
    return data
  },

  async update(id: number, updates: Partial<Venue>) {
    // 全角半角正規化
    const normalizedUpdates = { ...updates }
    if (normalizedUpdates.name) {
      normalizedUpdates.name = normalizeVenueName(normalizedUpdates.name)
    }
    if (normalizedUpdates.address) {
      normalizedUpdates.address = normalizeVenueName(normalizedUpdates.address)
    }
    const { data, error } = await supabase
      .from('venues')
      .update(normalizedUpdates as never)
      .eq('id', id)
      .select()
      .single()
    if (error) handleSupabaseError(error)
    return data
  },
}

// ============================================
// Groups API
// ============================================

export const groupsApi = {
  async getAll(tournamentId: number) {
    const { data, error } = await supabase
      .from('groups')
      .select('*')
      .eq('tournament_id', tournamentId)
      .order('id')
    if (error) handleSupabaseError(error)
    return data
  },
}

// ============================================
// Players API
// ============================================

export const playersApi = {
  async getByTeam(teamId: number) {
    const { data, error } = await supabase
      .from('players')
      .select('*')
      .eq('team_id', teamId)
      .order('number')
    if (error) handleSupabaseError(error)
    return data
  },

  async create(player: Omit<Player, 'id' | 'created_at' | 'updated_at'>) {
    // 全角半角正規化
    const normalizedPlayer = {
      ...player,
      name: player.name ? normalizePlayerName(player.name) : player.name,
      number: typeof player.number === 'string'
        ? parseInt(normalizeJerseyNumber(player.number), 10) || player.number
        : player.number,
    }
    const { data, error } = await supabase
      .from('players')
      .insert(normalizedPlayer as never)
      .select()
      .single()
    if (error) handleSupabaseError(error)
    return data
  },

  async update(id: number, updates: Partial<Player>) {
    // 全角半角正規化
    const normalizedUpdates = { ...updates }
    if (normalizedUpdates.name) {
      normalizedUpdates.name = normalizePlayerName(normalizedUpdates.name)
    }
    if (normalizedUpdates.number !== undefined && typeof normalizedUpdates.number === 'string') {
      normalizedUpdates.number = parseInt(normalizeJerseyNumber(normalizedUpdates.number as string), 10) || normalizedUpdates.number
    }
    const { data, error } = await supabase
      .from('players')
      .update(normalizedUpdates as never)
      .eq('id', id)
      .select()
      .single()
    if (error) handleSupabaseError(error)
    return data
  },
}

// ============================================
// Auth API
// ============================================

export const authApi = {
  async signIn(email: string, password: string) {
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
    })
    if (error) handleSupabaseError(error)
    return data
  },

  async signOut() {
    const { error } = await supabase.auth.signOut()
    if (error) handleSupabaseError(error)
  },

  async getSession() {
    const { data, error } = await supabase.auth.getSession()
    if (error) handleSupabaseError(error)
    return data.session
  },

  async getProfile(userId: string) {
    const { data, error } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .single()
    if (error) handleSupabaseError(error)
    return data
  },

  onAuthStateChange(callback: (event: AuthChangeEvent, session: Session | null) => void) {
    return supabase.auth.onAuthStateChange(callback)
  },
}

// ============================================
// Realtime Subscriptions
// ============================================

// Realtime payload型エイリアス
type RealtimePayload<T extends Record<string, unknown> = Record<string, unknown>> = RealtimePostgresChangesPayload<T>

export const realtimeApi = {
  subscribeToMatches(tournamentId: number, callback: (payload: RealtimePayload) => void) {
    return supabase
      .channel(`matches-changes-${tournamentId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'matches',
          filter: `tournament_id=eq.${tournamentId}`,
        },
        callback
      )
      .subscribe()
  },

  subscribeToGoals(callback: (payload: RealtimePayload) => void) {
    return supabase
      .channel('goals-changes')
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'goals',
        },
        callback
      )
      .subscribe()
  },

  subscribeToStandings(tournamentId: number, callback: (payload: RealtimePayload) => void) {
    return supabase
      .channel(`standings-changes-${tournamentId}`)
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'standings',
          filter: `tournament_id=eq.${tournamentId}`,
        },
        callback
      )
      .subscribe()
  },

  unsubscribe(channel: RealtimeChannel) {
    supabase.removeChannel(channel)
  },
}

// ============================================================================
// Leagues API
// ============================================================================
export const leaguesApi = {
  async getAll(): Promise<{ id: number; name: string }[]> {
    const { data, error } = await supabase
      .from('leagues')
      .select('*')
      .order('name')
    if (error) throw new Error(getErrorMessage(error))
    return (data || []) as { id: number; name: string }[]
  },

  async getByTournament(tournamentId: number): Promise<{ id: number; name: string }[]> {
    const { data, error } = await supabase
      .from('leagues')
      .select('id, name')
      .eq('tournament_id', tournamentId)
      .order('name')
    if (error) throw new Error(getErrorMessage(error))
    return (data || []) as { id: number; name: string }[]
  },

  async create(name: string): Promise<{ id: number; name: string }> {
    const { data, error } = await supabase
      .from('leagues')
      .insert({ name } as never)
      .select()
      .single()
    if (error) throw new Error(getErrorMessage(error))
    return data as { id: number; name: string }
  },

  async delete(id: number): Promise<void> {
    const { error } = await supabase
      .from('leagues')
      .delete()
      .eq('id', id)
    if (error) throw new Error(getErrorMessage(error))
  },
}

// ============================================================================
// Regions API
// ============================================================================
export const regionsApi = {
  async getAll(): Promise<{ id: number; name: string }[]> {
    const { data, error } = await supabase
      .from('regions')
      .select('*')
      .order('name')
    if (error) throw new Error(getErrorMessage(error))
    return (data || []) as { id: number; name: string }[]
  },

  async create(name: string): Promise<{ id: number; name: string }> {
    const { data, error } = await supabase
      .from('regions')
      .insert({ name } as never)
      .select()
      .single()
    if (error) throw new Error(getErrorMessage(error))
    return data as { id: number; name: string }
  },

  async delete(id: number): Promise<void> {
    const { error } = await supabase
      .from('regions')
      .delete()
      .eq('id', id)
    if (error) throw new Error(getErrorMessage(error))
  },
}

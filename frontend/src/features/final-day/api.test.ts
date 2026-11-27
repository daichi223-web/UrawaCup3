// 最終日（決勝トーナメント＋研修試合）の生成が、DB 関数 1 回の置換になっていること [R-09]
// 以前は「最終日の試合を全削除 → 決勝T を挿入 → 研修試合を全削除 → 研修試合を挿入」を別々に送っていた。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RecordedCall, SupabaseMock } from '@/test/supabaseMock'

const mock = vi.hoisted(() => ({ current: null as unknown as SupabaseMock }))
vi.mock('@/lib/supabase', async () => {
  const { createSupabaseMock } = await import('@/test/supabaseMock')
  mock.current = createSupabaseMock()
  return { supabase: mock.current.client, isSupabaseConfigured: true, withTimeout: <T,>(p: Promise<T>) => p }
})

import { finalDayApi } from './api'
import { ResultsExistError } from '@/lib/dbErrors'

const TOURNAMENT = {
  id: 2,
  end_date: '2026-03-22',
  qualification_rule: 'overall_ranking',
  bracket_method: 'seed_order',
  use_group_system: false,
  advancing_teams: 1,
  finals_start_time: '09:00',
  finals_match_duration: 60,
  finals_interval_minutes: 20,
  preliminary_start_time: '09:00',
  training_match_duration: 40,
  training_interval_minutes: 5,
  training_matches_per_team: 2,
}
// 予選の順位（1〜8 位）。上位 4 チームが決勝トーナメント
const STANDINGS = [1, 2, 3, 4, 5, 6, 7, 8].map((id, i) => ({
  tournament_id: 2,
  group_id: null,
  team_id: id,
  rank: i + 1,
  played: 4,
  won: 4 - Math.min(i, 4),
  drawn: 0,
  lost: Math.min(i, 4),
  goals_for: 20 - i,
  goals_against: i,
  goal_difference: 20 - 2 * i,
  points: (8 - i) * 2,
  team: { id, name: `チーム${id}`, short_name: `T${id}`, group_id: null, region: null, league_id: null, team_type: id === 5 ? 'local' : 'invited' },
}))
const VENUES = [
  { id: 10, name: '決勝会場', is_finals_venue: true, for_final_day: true, manager_team_id: null },
  { id: 20, name: '研修会場A', is_finals_venue: false, for_final_day: true, manager_team_id: 5 },
  { id: 30, name: '研修会場B', is_finals_venue: false, for_final_day: true, manager_team_id: null },
]

const eqArg = (call: RecordedCall, column: string) => call.ops.find((o) => o.method === 'eq' && o.args[0] === column)?.args[1]

function respondWithTournamentData(existingFinals: unknown[] = []) {
  mock.current.respond((call) => {
    if (call.kind === 'rpc') {
      if (call.name === 'replace_stage_matches') return { data: { deleted: 0, inserted: (call.args?.p_matches as unknown[]).length, results_discarded: 0 } }
      return { data: null }
    }
    switch (call.table) {
      case 'tournaments':
        return { data: TOURNAMENT }
      case 'groups':
        return { data: [] }
      case 'standings': {
        const not = call.ops.find((o) => o.method === 'not')
        if (not) {
          const excluded = String(not.args[2]).replace(/[()]/g, '').split(',').map(Number)
          return { data: STANDINGS.filter((s) => !excluded.includes(s.team_id)) }
        }
        return { data: STANDINGS }
      }
      case 'venues':
        if (eqArg(call, 'is_finals_venue') === true) return { data: VENUES.filter((v) => v.is_finals_venue) }
        return { data: VENUES.filter((v) => v.for_final_day) }
      case 'teams':
        return { data: STANDINGS.map((s) => s.team) }
      case 'matches': {
        // 既存の決勝トーナメントの試合（研修試合だけを作り直すときに読む）
        const stages = call.ops.find((o) => o.method === 'in' && o.args[0] === 'stage')?.args[1] as string[] | undefined
        if (stages && stages.includes('semifinal')) return { data: existingFinals }
        return { data: [] }
      }
      default:
        return undefined
    }
  })
}

type Payload = { stage: string; venue_id: number; home_team_id: number | null; away_team_id: number | null; match_time: string }

beforeEach(() => {
  mock.current.reset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('finalDayApi.generateFinalDaySchedule', () => {
  it('試合を直接 削除／挿入 せず、決勝T＋研修試合を 1 回の DB 関数で入れ替える', async () => {
    respondWithTournamentData()
    await finalDayApi.generateFinalDaySchedule(2, { qualificationRule: 'overall_ranking' })

    expect(mock.current.tableCalls('matches', 'delete')).toHaveLength(0)
    expect(mock.current.tableCalls('matches', 'insert')).toHaveLength(0)

    const rpc = mock.current.rpcCalls('replace_stage_matches')
    expect(rpc).toHaveLength(1)
    expect(rpc[0].args).toMatchObject({ p_tournament_id: 2, p_force: false })
    expect([...(rpc[0].args?.p_stages as string[])].sort()).toEqual(['final', 'semifinal', 'third_place', 'training'])

    const matches = rpc[0].args?.p_matches as Payload[]
    const byStage = (stage: string) => matches.filter((m) => m.stage === stage)
    // 準決勝は 1 位 対 4 位、2 位 対 3 位（シード順）
    expect(byStage('semifinal').map((m) => [m.home_team_id, m.away_team_id])).toEqual([
      [1, 4],
      [2, 3],
    ])
    expect(byStage('third_place')).toHaveLength(1)
    expect(byStage('final')).toHaveLength(1)
    expect(byStage('final')[0]).toMatchObject({ home_team_id: null, away_team_id: null, venue_id: 10 })
    // 研修試合: 決勝進出の 4 チームは入らない。決勝・3位決定戦の会場（10）は使わない
    const training = byStage('training')
    expect(training.length).toBeGreaterThan(0)
    const trainingTeams = new Set(training.flatMap((m) => [m.home_team_id, m.away_team_id]).filter((x): x is number => x !== null))
    expect([...trainingTeams].sort()).toEqual([5, 6, 7, 8])
    expect(training.every((m) => m.venue_id !== 10)).toBe(true)
  })

  it('結果が入力済みで DB が拒否したら ResultsExistError。force を付けると上書き指定で呼ぶ', async () => {
    respondWithTournamentData()
    mock.current.respond((call) =>
      call.kind === 'rpc' && call.name === 'replace_stage_matches' && call.args?.p_force !== true
        ? { error: { code: 'UC001', message: '結果が入力済みの試合が 2 件あります。置換すると、その結果と得点者は削除されます', details: '2', hint: 'results_exist' } }
        : undefined
    )
    const err = await finalDayApi.generateFinalDaySchedule(2, { qualificationRule: 'overall_ranking' }).catch((e) => e)
    expect(err).toBeInstanceOf(ResultsExistError)
    expect((err as ResultsExistError).count).toBe(2)

    await finalDayApi.generateFinalDaySchedule(2, { qualificationRule: 'overall_ranking', force: true })
    const calls = mock.current.rpcCalls('replace_stage_matches')
    expect(calls[calls.length - 1].args?.p_force).toBe(true)
    expect(mock.current.tableCalls('matches', 'delete')).toHaveLength(0)
  })
})

describe('finalDayApi.generateTrainingMatches', () => {
  it('研修試合だけを 1 回の DB 関数で入れ替える（決勝トーナメントには触れない）', async () => {
    respondWithTournamentData([
      { venue_id: 10, stage: 'semifinal', home_team_id: 1, away_team_id: 4, match_time: '09:00:00' },
      { venue_id: 10, stage: 'semifinal', home_team_id: 2, away_team_id: 3, match_time: '10:20:00' },
      { venue_id: 10, stage: 'third_place', home_team_id: null, away_team_id: null, match_time: '11:40:00' },
      { venue_id: 10, stage: 'final', home_team_id: null, away_team_id: null, match_time: '13:00:00' },
    ])
    await finalDayApi.generateTrainingMatches(2)

    expect(mock.current.tableCalls('matches', 'delete')).toHaveLength(0)
    expect(mock.current.tableCalls('matches', 'insert')).toHaveLength(0)
    const rpc = mock.current.rpcCalls('replace_stage_matches')
    expect(rpc).toHaveLength(1)
    expect(rpc[0].args?.p_stages).toEqual(['training'])
    const matches = rpc[0].args?.p_matches as Payload[]
    expect(matches.every((m) => m.stage === 'training')).toBe(true)
    const teams = new Set(matches.flatMap((m) => [m.home_team_id, m.away_team_id]).filter((x): x is number => x !== null))
    expect([...teams].sort()).toEqual([5, 6, 7, 8])
  })
})

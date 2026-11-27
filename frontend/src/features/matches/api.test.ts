// 試合結果の保存・順位表の再計算・予選日程の置換が、DB 関数 1 回の呼び出しになっていること。
// （ブラウザから standings / goals / matches を「消して入れ直す」複数リクエストにしない）
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseMock } from '@/test/supabaseMock'

const mock = vi.hoisted(() => ({ current: null as unknown as SupabaseMock }))
vi.mock('@/lib/supabase', async () => {
  const { createSupabaseMock } = await import('@/test/supabaseMock')
  mock.current = createSupabaseMock()
  return { supabase: mock.current.client, isSupabaseConfigured: true, withTimeout: <T,>(p: Promise<T>) => p }
})

import { matchApi } from './api'
import { standingsApi } from '@/lib/api'
import { ResultsExistError } from '@/lib/dbErrors'

const savedRow = { id: 5, tournament_id: 2, group_id: null, stage: 'semifinal', status: 'completed' }

beforeEach(() => {
  mock.current.reset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mock.current.respond((call) => {
    if (call.kind === 'rpc' && call.name === 'save_match_result') return { data: savedRow }
    if (call.kind === 'from' && call.table === 'matches') return { data: savedRow }
    return undefined
  })
})

describe('matchApi.updateScore（試合結果の保存）', () => {
  it('PK 戦のスコアを DB に送る（同点 1-1・PK 4-3） [R-07]', async () => {
    await matchApi.updateScore(5, {
      homeScoreHalf1: 1,
      homeScoreHalf2: 0,
      awayScoreHalf1: 0,
      awayScoreHalf2: 1,
      hasPenaltyShootout: true,
      homePk: 4,
      awayPk: 3,
      goals: [],
    })
    const rpc = mock.current.rpcCalls('save_match_result')
    expect(rpc).toHaveLength(1)
    expect(rpc[0].args?.p_match_id).toBe(5)
    expect(rpc[0].args?.p_result).toMatchObject({
      home_score_half1: 1,
      home_score_half2: 0,
      away_score_half1: 0,
      away_score_half2: 1,
      has_penalty_shootout: true,
      home_pk: 4,
      away_pk: 3,
    })
  })

  it('スコア・得点者・順位表を別々のリクエストで書かない（1 回の DB 関数にまとめる） [R-04/R-05/R-13]', async () => {
    await matchApi.updateScore(1, {
      homeScoreHalf1: 1,
      homeScoreHalf2: 1,
      awayScoreHalf1: 0,
      awayScoreHalf2: 1,
      goals: [
        { teamId: 2001, playerId: 1, scorerName: '選手A', jerseyNumber: 9, minute: 10, half: 1, isOwnGoal: false },
        { teamId: 2002, playerId: null, scorerName: '選手B', jerseyNumber: null, minute: 45, half: 2, isOwnGoal: true },
      ] as never,
    })
    // ブラウザからの直接の書き込みが無いこと
    expect(mock.current.tableCalls('goals', 'delete')).toHaveLength(0)
    expect(mock.current.tableCalls('goals', 'insert')).toHaveLength(0)
    expect(mock.current.tableCalls('matches', 'update')).toHaveLength(0)
    expect(mock.current.tableCalls('standings')).toHaveLength(0)
    // 得点者は結果と同じ呼び出しで渡す
    const rpc = mock.current.rpcCalls('save_match_result')
    expect(rpc).toHaveLength(1)
    expect(rpc[0].args?.p_goals).toEqual([
      expect.objectContaining({ team_id: 2001, player_id: 1, player_name: '選手A', jersey_number: 9, minute: 10, half: 1, is_own_goal: false }),
      expect.objectContaining({ team_id: 2002, player_id: null, player_name: '選手B', jersey_number: null, minute: 45, half: 2, is_own_goal: true }),
    ])
  })

  it('DB が拒否したら例外にする（握りつぶさない）', async () => {
    mock.current.respond((call) =>
      call.kind === 'rpc' && call.name === 'save_match_result'
        ? { data: null, error: { code: '42501', message: 'この試合の結果を入力する権限がありません（担当会場の試合だけ入力できます）' } }
        : undefined
    )
    await expect(
      matchApi.updateScore(2, { homeScoreHalf1: 1, homeScoreHalf2: 0, awayScoreHalf1: 0, awayScoreHalf2: 0 })
    ).rejects.toThrow(/権限/)
  })
})

describe('standingsApi.recalculate（順位表の再計算）', () => {
  it('ブラウザから standings を消したり入れたりせず、DB 関数に任せる [R-04/R-05/R-06]', async () => {
    await standingsApi.recalculate(2)
    await standingsApi.recalculate(1, 'A')
    expect(mock.current.tableCalls('standings', 'delete')).toHaveLength(0)
    expect(mock.current.tableCalls('standings', 'insert')).toHaveLength(0)
    const rpc = mock.current.rpcCalls('recalculate_standings')
    expect(rpc.map((c) => c.args)).toEqual([{ p_tournament_id: 2 }, { p_tournament_id: 1 }])
  })

  it('DB がエラーを返したら例外にする', async () => {
    mock.current.respond((call) =>
      call.kind === 'rpc' && call.name === 'recalculate_standings'
        ? { error: { code: '42501', message: '順位表の再計算は管理者・会場担当だけが実行できます' } }
        : undefined
    )
    await expect(standingsApi.recalculate(2)).rejects.toThrow(/管理者・会場担当/)
  })
})

describe('matchApi.replacePreliminarySchedule（予選日程の置換） [R-09]', () => {
  const matches = [
    { group_id: null, venue_id: 201, home_team_id: 2001, away_team_id: 2002, match_date: '2026-03-20', match_time: '09:00', match_order: 1, is_b_match: false },
  ]
  const assignments = [{ venue_id: 201, team_id: 2001, match_day: 1, slot_order: 1 }]

  it('会場配置と試合を 1 回の DB 関数で入れ替える（削除と挿入を別々に送らない）', async () => {
    mock.current.respond((call) =>
      call.kind === 'rpc' && call.name === 'replace_preliminary_schedule'
        ? { data: { deleted: 72, inserted: 1, assignments: 1, results_discarded: 0 } }
        : undefined
    )
    const res = await matchApi.replacePreliminarySchedule(2, matches, assignments)
    expect(res).toEqual({ deleted: 72, inserted: 1, assignments: 1, resultsDiscarded: 0 })
    expect(mock.current.calls).toHaveLength(1)
    expect(mock.current.calls[0]).toMatchObject({
      kind: 'rpc',
      name: 'replace_preliminary_schedule',
      args: { p_tournament_id: 2, p_matches: matches, p_assignments: assignments, p_force: false },
    })
  })

  it('結果が入力済みで DB が拒否したら ResultsExistError（件数つき）。上書き指定つきの呼び直しができる', async () => {
    mock.current.respond((call) => {
      if (call.kind !== 'rpc' || call.name !== 'replace_preliminary_schedule') return undefined
      return call.args?.p_force
        ? { data: { deleted: 72, inserted: 1, assignments: 0, results_discarded: 12 } }
        : { error: { code: 'UC001', message: '結果が入力済みの予選試合が 12 件あります。置換すると、その結果と得点者は削除されます', details: '12', hint: 'results_exist' } }
    })
    const err = await matchApi.replacePreliminarySchedule(2, matches, null).catch((e) => e)
    expect(err).toBeInstanceOf(ResultsExistError)
    expect((err as ResultsExistError).count).toBe(12)

    const res = await matchApi.replacePreliminarySchedule(2, matches, null, { force: true })
    expect(res.resultsDiscarded).toBe(12)
    expect(mock.current.rpcCalls('replace_preliminary_schedule')[1].args).toMatchObject({ p_assignments: null, p_force: true })
  })
})

describe('matchApi.resetResult（結果のリセット）: 他の端末との照合 [独立レビュー 軽1]', () => {
  it('画面を開いた時点の更新時刻を DB に渡す（保存と同じ照合）。渡さなければ null', async () => {
    await matchApi.resetResult(3, { expectedUpdatedAt: '2026-03-20T09:00:00.123456+00:00' })
    await matchApi.resetResult(3)
    const rpc = mock.current.rpcCalls('reset_match_result')
    expect(rpc.map((c) => c.args)).toEqual([
      { p_match_id: 3, p_expected_updated_at: '2026-03-20T09:00:00.123456+00:00' },
      { p_match_id: 3, p_expected_updated_at: null },
    ])
  })
})

describe('matchApi.resetResult（結果のリセット） [R-14]', () => {
  it('DB 関数 1 回で行い、失敗は例外にする', async () => {
    await matchApi.resetResult(3)
    expect(mock.current.calls).toHaveLength(1)
    expect(mock.current.calls[0]).toMatchObject({ kind: 'rpc', name: 'reset_match_result', args: { p_match_id: 3 } })

    mock.current.respond((call) =>
      call.kind === 'rpc' && call.name === 'reset_match_result' ? { error: { code: '42501', message: '権限がありません' } } : undefined
    )
    await expect(matchApi.resetResult(3)).rejects.toThrow(/権限/)
  })
})

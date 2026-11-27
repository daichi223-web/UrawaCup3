// matchStore（承認パネル用のストア）: 独立レビューの指摘（軽2・軽5）
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseMock } from '@/test/supabaseMock'

const mock = vi.hoisted(() => ({ current: null as unknown as SupabaseMock }))
vi.mock('@/lib/supabase', async () => {
  const { createSupabaseMock } = await import('@/test/supabaseMock')
  mock.current = createSupabaseMock()
  return { supabase: mock.current.client, isSupabaseConfigured: true, withTimeout: <T,>(p: Promise<T>) => p }
})
vi.mock('react-hot-toast', () => ({ default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))

import { useMatchStore } from './matchStore'

beforeEach(() => {
  mock.current.reset()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mock.current.respond((call) => {
    if (call.kind === 'rpc' && call.name === 'save_match_result') return { data: { id: 5, tournament_id: 2, group_id: null, stage: 'semifinal' } }
    if (call.kind === 'from' && call.table === 'matches') return { data: { id: 5, tournament_id: 2, group_id: null, stage: 'semifinal' } }
    return undefined
  })
})

describe('matchStore.resubmitMatch（却下された結果の再提出）', () => {
  it('承認状態を「承認待ち」に戻すだけで、却下理由は書き換えない [独立レビュー 軽2]', async () => {
    // DB のトリガー（guard_match_update）は、管理者以外が rejection_reason を変えると止める。
    // 以前は rejection_reason: null を一緒に送っていたので、必ず失敗していた。
    const ok = await useMatchStore.getState().resubmitMatch(1, 0)
    expect(ok).toBe(true)
    const updates = mock.current.tableCalls('matches', 'update')
    expect(updates).toHaveLength(1)
    const payload = updates[0].ops.find((o) => o.method === 'update')?.args[0] as Record<string, unknown>
    expect(payload).toEqual({ approval_status: 'pending' })
    expect('rejection_reason' in payload).toBe(false)
  })
})

describe('matchStore.updateMatchScore', () => {
  it('PK 戦のスコアも DB に送る [独立レビュー 軽5]', async () => {
    const ok = await useMatchStore.getState().updateMatchScore(5, {
      homeScoreHalf1: 1,
      homeScoreHalf2: 0,
      awayScoreHalf1: 0,
      awayScoreHalf2: 1,
      hasPenaltyShootout: true,
      homePK: 4,
      awayPK: 3,
      goals: [],
    })
    expect(ok).toBe(true)
    const rpc = mock.current.rpcCalls('save_match_result')
    expect(rpc).toHaveLength(1)
    expect(rpc[0].args?.p_result).toMatchObject({ has_penalty_shootout: true, home_pk: 4, away_pk: 3 })
    // 得点者はこのストアからは送らない（null = 得点者には触れない）
    expect(rpc[0].args?.p_goals).toBeNull()
  })
})

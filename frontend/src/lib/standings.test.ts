// 順位計算・同率処理（DB 関数 recalculate_standings_internal と同じ規則）
import { describe, expect, it } from 'vitest'
import {
  compareByRankingRules,
  compareOverall,
  computeStandings,
  countsForStandings,
  findCutoffTie,
  type StandingMatch,
  type StandingTeam,
} from './standings'

const done = (homeTeamId: number, awayTeamId: number, homeScore: number, awayScore: number, extra: Partial<StandingMatch> = {}): StandingMatch => ({
  homeTeamId, awayTeamId, homeScore, awayScore, stage: 'preliminary', status: 'completed', isBMatch: false, approvalStatus: null, ...extra,
})

const league: StandingTeam[] = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]
const byTeam = (rows: ReturnType<typeof computeStandings>) => Object.fromEntries(rows.map((r) => [r.teamId, r]))

describe('countsForStandings（数える試合）', () => {
  it('予選・完了・A戦・承認済み（または承認フロー未使用）だけを数える', () => {
    expect(countsForStandings(done(1, 2, 1, 0))).toBe(true)
    expect(countsForStandings(done(1, 2, 1, 0, { approvalStatus: 'approved' }))).toBe(true)
    expect(countsForStandings(done(1, 2, 1, 0, { stage: undefined }))).toBe(true)
  })

  it.each([
    ['準決勝', { stage: 'semifinal' }],
    ['決勝', { stage: 'final' }],
    ['3位決定戦', { stage: 'third_place' }],
    ['研修試合', { stage: 'training' }],
    ['B戦', { isBMatch: true }],
    ['未完了', { status: 'scheduled' }],
    ['試合中', { status: 'in_progress' }],
    ['承認待ち', { approvalStatus: 'pending' }],
    ['却下', { approvalStatus: 'rejected' }],
    ['チーム未定', { homeTeamId: null }],
  ])('%s は数えない', (_label, extra) => {
    expect(countsForStandings(done(1, 2, 1, 0, extra as Partial<StandingMatch>))).toBe(false)
  })
})

describe('computeStandings（1リーグ制）', () => {
  it('勝 3・分 1・負 0、得失点差と総得点を集計する', () => {
    const rows = byTeam(computeStandings(league, [done(1, 2, 2, 1), done(3, 4, 1, 1), done(1, 3, 0, 0)], { singleLeague: true }))
    expect(rows[1]).toMatchObject({ played: 2, won: 1, drawn: 1, lost: 0, goalsFor: 2, goalsAgainst: 1, goalDifference: 1, points: 4, rank: 1 })
    expect(rows[3]).toMatchObject({ played: 2, won: 0, drawn: 2, lost: 0, goalsFor: 1, goalsAgainst: 1, goalDifference: 0, points: 2, rank: 2 })
    expect(rows[4]).toMatchObject({ played: 1, drawn: 1, points: 1, rank: 3 })
    expect(rows[2]).toMatchObject({ played: 1, lost: 1, points: 0, goalDifference: -1, rank: 4 })
  })

  it('決勝トーナメント・研修試合の結果は予選の順位に入らない [R-06]', () => {
    const prelim = [done(1, 2, 2, 1), done(3, 4, 1, 0)]
    const before = computeStandings(league, prelim, { singleLeague: true })
    const after = computeStandings(
      league,
      [
        ...prelim,
        done(1, 3, 5, 0, { stage: 'semifinal' }),
        done(2, 4, 0, 3, { stage: 'training' }),
        done(1, 4, 2, 0, { stage: 'final' }),
        done(2, 3, 9, 0, { stage: 'third_place' }),
      ],
      { singleLeague: true }
    )
    expect(after).toEqual(before)
    expect(after.every((r) => r.played === 1)).toBe(true)
  })

  it('B戦の結果は順位に入らない', () => {
    const rows = byTeam(computeStandings(league, [done(1, 2, 0, 9, { isBMatch: true })], { singleLeague: true }))
    expect(rows[1].played).toBe(0)
    expect(rows[2].points).toBe(0)
  })

  it('勝点が同じなら得失点差、それも同じなら総得点で決まる', () => {
    // 1: 3-0 勝ち（+3）/ 2: 1-0 勝ち（+1）/ 3: 4-3 勝ち（+1, 得点 4）
    const teams: StandingTeam[] = [1, 2, 3, 4, 5, 6].map((id) => ({ id }))
    const rows = computeStandings(teams, [done(1, 4, 3, 0), done(2, 5, 1, 0), done(3, 6, 4, 3)], { singleLeague: true })
    expect(rows.slice(0, 3).map((r) => r.teamId)).toEqual([1, 3, 2])
    expect(rows.slice(0, 3).every((r) => !r.tied)).toBe(true)
  })

  it('勝点・得失点差・総得点が全部同じなら「同率」とし、暫定的にチーム ID の小さい順に並べる [判断③]', () => {
    // 3 と 4 が 1-1 の引き分け → 完全に同じ成績
    const rows = computeStandings(league, [done(1, 2, 2, 0), done(4, 3, 1, 1)], { singleLeague: true })
    expect(rows.map((r) => [r.teamId, r.rank, r.tied])).toEqual([
      [1, 1, false],
      [3, 2, true],
      [4, 3, true],
      [2, 4, false],
    ])
    // チームの並び順（DB が返す順）を変えても結果は同じ = たまたまの順番に左右されない
    const shuffled = computeStandings([...league].reverse(), [done(4, 3, 1, 1), done(1, 2, 2, 0)], { singleLeague: true })
    expect(shuffled).toEqual(rows)
  })

  it('まだ試合をしていないチームどうしは「同率」と記録しない', () => {
    const rows = computeStandings(league, [], { singleLeague: true })
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3, 4])
    expect(rows.every((r) => !r.tied && r.played === 0)).toBe(true)
  })

  it('スコアが空（null）のまま完了になっている試合は数えない（0-0 の引き分け扱いにしない） [独立レビュー 中1]', () => {
    const rows = byTeam(
      computeStandings(
        league,
        [done(1, 2, null as unknown as number, null as unknown as number), done(3, 4, 1, null as unknown as number)],
        { singleLeague: true }
      )
    )
    expect(rows[1]).toMatchObject({ played: 0, drawn: 0, points: 0 })
    expect(rows[3].played).toBe(0)
    expect(countsForStandings(done(1, 2, null as unknown as number, 0))).toBe(false)
  })

  it('勝敗は合計スコアから決める。result 列がスコアと食い違っていても左右されない [独立レビュー 中1]', () => {
    // 0-5 なのに result が home_win になっている試合
    const rows = byTeam(computeStandings(league, [done(1, 2, 0, 5, { result: 'home_win' })], { singleLeague: true }))
    expect(rows[2]).toMatchObject({ won: 1, lost: 0, points: 3, goalsFor: 5 })
    expect(rows[1]).toMatchObject({ won: 0, lost: 1, points: 0 })
  })
})

describe('computeStandings（グループ制）', () => {
  const teams: StandingTeam[] = [
    { id: 1, groupId: 'A' }, { id: 2, groupId: 'A' }, { id: 3, groupId: 'A' },
    { id: 4, groupId: 'B' }, { id: 5, groupId: 'B' },
    { id: 6, groupId: null },
  ]

  it('グループごとに順位を付ける。グループの無いチームは載せない。1 チーム 1 行', () => {
    const rows = computeStandings(teams, [done(1, 2, 2, 0), done(2, 3, 0, 1), done(4, 5, 2, 2)], { singleLeague: false })
    expect(rows.map((r) => [r.groupId, r.teamId, r.rank])).toEqual([
      ['A', 1, 1], ['A', 3, 2], ['A', 2, 3],
      ['B', 4, 1], ['B', 5, 2],
    ])
    expect(new Set(rows.map((r) => r.teamId)).size).toBe(rows.length)
  })

  it('別グループどうしの試合（準決勝を誤って予選扱いにした場合など）は数えない', () => {
    const rows = byTeam(computeStandings(teams, [done(1, 4, 5, 0)], { singleLeague: false }))
    expect(rows[1].played).toBe(0)
    expect(rows[4].played).toBe(0)
  })
})

describe('総合順位と進出境界', () => {
  const e = (teamId: number, points: number, goalDifference: number, goalsFor: number, groupId: string | null = null, groupRank = 1) => ({
    teamId, points, goalDifference, goalsFor, groupId, groupRank,
  })

  it('compareByRankingRules: 勝点 → 得失点差 → 総得点', () => {
    expect(compareByRankingRules(e(1, 6, 0, 0), e(2, 3, 9, 9))).toBeLessThan(0)
    expect(compareByRankingRules(e(1, 6, 1, 0), e(2, 6, 2, 0))).toBeGreaterThan(0)
    expect(compareByRankingRules(e(1, 6, 2, 5), e(2, 6, 2, 4))).toBeLessThan(0)
    expect(compareByRankingRules(e(1, 6, 2, 5), e(2, 6, 2, 5))).toBe(0)
  })

  it('compareOverall: 完全同率はグループ ID → グループ内順位 → チーム ID で決定的に並ぶ', () => {
    const list = [e(9, 7, 2, 5, 'B', 1), e(3, 7, 2, 5, 'A', 2), e(5, 7, 2, 5, 'A', 1), e(1, 9, 0, 0, 'C', 1)]
    expect([...list].sort(compareOverall).map((x) => x.teamId)).toEqual([1, 5, 3, 9])
    expect([...list].reverse().sort(compareOverall).map((x) => x.teamId)).toEqual([1, 5, 3, 9])
  })

  it('findCutoffTie: 4 位と 5 位が完全に並んでいるとき、境界で同率のチームを返す', () => {
    const sorted = [e(1, 12, 9, 12), e(2, 9, 4, 8), e(3, 7, 2, 5), e(4, 7, 2, 5), e(5, 7, 2, 5), e(6, 3, -4, 2)]
    expect(findCutoffTie(sorted, 4).map((x) => x.teamId)).toEqual([3, 4, 5])
  })

  it('findCutoffTie: 境界が並んでいなければ空（境界より上だけの同率は関係ない）', () => {
    const sorted = [e(1, 12, 9, 12), e(2, 7, 2, 5), e(3, 7, 2, 5), e(4, 6, 2, 5), e(5, 4, 0, 3)]
    expect(findCutoffTie(sorted, 4)).toEqual([])
    expect(findCutoffTie(sorted.slice(0, 4), 4)).toEqual([])
  })
})

/**
 * 順位計算（純粋ロジック）
 *
 * 正式な順位表は DB が計算する（supabase/schema.sql の recalculate_standings_internal）。
 * このファイルは同じ規則を TypeScript で書いたもので、次の用途に使う:
 *   ・standings がまだ無いときの暫定計算（決勝進出チームの算出など）
 *   ・総合順位の並べ替え
 *   ・規則そのものの単体テスト
 * 規則を変えるときは、DB 関数とこのファイルの両方を直すこと。
 *
 * 規則:
 *   ・数える試合: 予選（stage = preliminary）・完了・A戦（B戦でない）・
 *     承認済みまたは承認フロー未使用（approval_status が null / approved）・両チーム確定・
 *     両チームの合計スコアが入っている（空のまま完了になっている試合は数えない）
 *   ・勝敗は合計スコアから決める（result 列は見ない。スコアと食い違っていても順位が狂わないように）
 *   ・勝 3 点、分 1 点、負 0 点
 *   ・順位: 勝点 → 得失点差 → 総得点。そこまで同じなら「同率」で、暫定的にチーム ID の小さい順
 *     （同率の正式な決め方は大会規定で決める。docs/fixes-2026-11-26.md「判断③」）
 */

export interface StandingTeam {
  id: number
  /** グループ制のときのグループ。1リーグ制では使わない */
  groupId?: string | null
}

export interface StandingMatch {
  homeTeamId: number | null | undefined
  awayTeamId: number | null | undefined
  homeScore: number | null | undefined
  awayScore: number | null | undefined
  stage?: string | null
  status?: string | null
  isBMatch?: boolean | null
  approvalStatus?: string | null
  /** 順位計算には使わない（勝敗は合計スコアから決める）。呼び出し側の都合で渡してもよい */
  result?: string | null
}

export interface StandingRow {
  teamId: number
  groupId: string | null
  rank: number
  played: number
  won: number
  drawn: number
  lost: number
  goalsFor: number
  goalsAgainst: number
  goalDifference: number
  points: number
  /** 勝点・得失点差・総得点がすべて同じチームが、同じ区分に他にもいる（試合数 0 のチームは対象外） */
  tied: boolean
}

export const POINTS_FOR_WIN = 3
export const POINTS_FOR_DRAW = 1

/** その試合を順位に数えるか */
export function countsForStandings(m: StandingMatch): boolean {
  if (m.homeTeamId == null || m.awayTeamId == null) return false
  if ((m.stage ?? 'preliminary') !== 'preliminary') return false
  if (m.status !== 'completed') return false
  if (m.homeScore == null || m.awayScore == null) return false
  if (m.isBMatch === true) return false
  if (m.approvalStatus != null && m.approvalStatus !== 'approved') return false
  return true
}

/** 勝点 → 得失点差 → 総得点（多い方が上）。同じなら 0 */
export function compareByRankingRules(
  a: { points: number; goalDifference: number; goalsFor: number },
  b: { points: number; goalDifference: number; goalsFor: number }
): number {
  if (a.points !== b.points) return b.points - a.points
  if (a.goalDifference !== b.goalDifference) return b.goalDifference - a.goalDifference
  if (a.goalsFor !== b.goalsFor) return b.goalsFor - a.goalsFor
  return 0
}

/**
 * 順位表を計算する。
 *
 * @param singleLeague true なら全チームを 1 つの表にする。false ならチームの groupId ごと
 *                     （グループの無いチームは表に載せない）。
 * @returns 区分（グループ）ごと・順位順に並んだ行
 */
export function computeStandings(
  teams: StandingTeam[],
  matches: StandingMatch[],
  options: { singleLeague: boolean }
): StandingRow[] {
  const groupOf = new Map<number, string | null>()
  for (const t of teams) {
    if (options.singleLeague) groupOf.set(t.id, null)
    else if (t.groupId) groupOf.set(t.id, t.groupId)
  }

  const rows = new Map<number, StandingRow>()
  for (const [teamId, groupId] of groupOf) {
    rows.set(teamId, {
      teamId, groupId, rank: 0, played: 0, won: 0, drawn: 0, lost: 0,
      goalsFor: 0, goalsAgainst: 0, goalDifference: 0, points: 0, tied: false,
    })
  }

  for (const m of matches) {
    if (!countsForStandings(m)) continue
    const home = rows.get(m.homeTeamId as number)
    const away = rows.get(m.awayTeamId as number)
    // 表に載っていないチーム、別の区分どうしの試合は数えない
    if (!home || !away || home.groupId !== away.groupId) continue

    const hs = m.homeScore as number
    const as = m.awayScore as number
    const result = hs > as ? 'home_win' : hs < as ? 'away_win' : 'draw'

    home.played++
    away.played++
    home.goalsFor += hs
    home.goalsAgainst += as
    away.goalsFor += as
    away.goalsAgainst += hs
    if (result === 'home_win') {
      home.won++
      away.lost++
    } else if (result === 'away_win') {
      away.won++
      home.lost++
    } else {
      home.drawn++
      away.drawn++
    }
  }

  const byGroup = new Map<string, StandingRow[]>()
  for (const r of rows.values()) {
    r.goalDifference = r.goalsFor - r.goalsAgainst
    r.points = r.won * POINTS_FOR_WIN + r.drawn * POINTS_FOR_DRAW
    const key = r.groupId ?? ''
    byGroup.set(key, [...(byGroup.get(key) ?? []), r])
  }

  const out: StandingRow[] = []
  for (const key of [...byGroup.keys()].sort()) {
    const group = byGroup.get(key)!
    group.sort((a, b) => compareByRankingRules(a, b) || a.teamId - b.teamId)
    group.forEach((r, i) => {
      r.rank = i + 1
      r.tied = r.played > 0 && group.some((o) => o !== r && compareByRankingRules(o, r) === 0)
    })
    out.push(...group)
  }
  return out
}

/**
 * 総合順位（全チーム通し）の並び順。
 * 勝点 → 得失点差 → 総得点 → グループ ID → グループ内順位 → チーム ID。
 */
export function compareOverall(
  a: { points: number; goalDifference: number; goalsFor: number; groupId?: string | null; groupRank?: number; teamId: number },
  b: { points: number; goalDifference: number; goalsFor: number; groupId?: string | null; groupRank?: number; teamId: number }
): number {
  return (
    compareByRankingRules(a, b) ||
    (a.groupId ?? '').localeCompare(b.groupId ?? '') ||
    (a.groupRank ?? 0) - (b.groupRank ?? 0) ||
    a.teamId - b.teamId
  )
}

/**
 * 上位 cutoff チームを選ぶとき、境界（cutoff 位と cutoff+1 位）が
 * 勝点・得失点差・総得点まで完全に並んでいるか。
 * 並んでいれば、その境界で同率のチーム（順位順）を返す。並んでいなければ空配列。
 */
export function findCutoffTie<T extends { points: number; goalDifference: number; goalsFor: number }>(
  sortedEntries: T[],
  cutoff: number
): T[] {
  if (sortedEntries.length <= cutoff || cutoff < 1) return []
  const last = sortedEntries[cutoff - 1]
  const next = sortedEntries[cutoff]
  if (compareByRankingRules(last, next) !== 0) return []
  return sortedEntries.filter((e) => compareByRankingRules(e, last) === 0)
}

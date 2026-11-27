// src/lib/scheduleGenerator/pattern.ts
/**
 * 会場内 4 チームの「並び順 → 試合パターン」
 *
 * ここが唯一の定義。実際の試合生成（schedule/venue-based.ts）も、
 * 会場配置の最適化（scoring/・assignment/）も、1 日目の対戦ペアの抽出（utils/pairs.ts）も、
 * 必ずこのファイルの関数を通す。
 *
 * 以前は、最適化側が「A戦 = (1,2)(3,4)(2,3)(1,4)、B戦 = (1,3)(2,4)」という固定の対応で
 * 採点していた一方、試合生成側は地元校/招待校の構成で別のパターンを使っていた。
 * その食い違いで、最適化器が「再戦なし」と報告した日程に Day1/Day2 の A戦の再戦が入っていた
 * （docs/review-2026-11-26.md R-10）。
 *
 * A戦と B戦は独立した区分で、同じペアが A戦にも B戦にも出てよい
 * （docs/communication-analysis-2026-01-19.md）。
 */

import type { MatchPatternEntry } from './types'
import { getMatchPattern } from './constants'

/** 0 始まりのチーム位置のペア */
export type PairIndex = [number, number]

/**
 * 会場のチーム構成（地元校/招待校）に応じた 6 枠の試合パターンを返す。
 * home / away は並び順の番号（1 始まり）。
 *
 * - 地元 2＋招待 2: A戦は 4 試合とも「地元 対 招待」。B戦はそのうち 2 組をもう一度。
 * - 地元 3＋招待 1 / 地元 1＋招待 3: 専用パターン
 *   （B戦の回数がチームで偏る。扱いはユーザー判断待ち: docs/fixes-2026-11-26.md）
 * - それ以外（4 チームでない場合を含む）: 標準パターン B
 */
export function getVenueMatchPattern(teams: { teamType?: string }[]): MatchPatternEntry[] {
  if (teams.length !== 4) {
    return getMatchPattern('B')
  }

  const localIndices: number[] = []
  const invitedIndices: number[] = []

  teams.forEach((team, idx) => {
    if (team.teamType === 'local') {
      localIndices.push(idx + 1)
    } else {
      invitedIndices.push(idx + 1)
    }
  })

  // 地元2 + 招待2 の場合
  if (localIndices.length === 2 && invitedIndices.length === 2) {
    const [L1, L2] = localIndices
    const [I1, I2] = invitedIndices

    return [
      { slot: 1, home: L1, away: I1, isBMatch: false },
      { slot: 2, home: L2, away: I2, isBMatch: false },
      { slot: 3, home: L1, away: I1, isBMatch: true },
      { slot: 4, home: L1, away: I2, isBMatch: false },
      { slot: 5, home: L2, away: I1, isBMatch: false },
      { slot: 6, home: L2, away: I2, isBMatch: true },
    ]
  }

  // 地元3 + 招待1 の場合
  if (localIndices.length === 3 && invitedIndices.length === 1) {
    const [L1, L2, L3] = localIndices
    const [I1] = invitedIndices

    return [
      { slot: 1, home: L1, away: I1, isBMatch: false },
      { slot: 2, home: L2, away: L3, isBMatch: false },
      { slot: 3, home: L2, away: I1, isBMatch: true },
      { slot: 4, home: L1, away: L2, isBMatch: false },
      { slot: 5, home: L3, away: I1, isBMatch: false },
      { slot: 6, home: L1, away: I1, isBMatch: true },
    ]
  }

  // 地元1 + 招待3 の場合
  if (localIndices.length === 1 && invitedIndices.length === 3) {
    const [L1] = localIndices
    const [I1, I2, I3] = invitedIndices

    return [
      { slot: 1, home: L1, away: I1, isBMatch: false },
      { slot: 2, home: I2, away: I3, isBMatch: false },
      { slot: 3, home: L1, away: I2, isBMatch: true },
      { slot: 4, home: L1, away: I3, isBMatch: false },
      { slot: 5, home: I1, away: I2, isBMatch: false },
      { slot: 6, home: L1, away: I1, isBMatch: true },
    ]
  }

  return getMatchPattern('B')
}

/**
 * その並び順で実際に組まれる A戦・B戦のペアを、0 始まりの位置で返す。
 * チーム数が足りない位置を含むペアは除く（試合生成側も、その枠は「チームが不足」で作らない）。
 */
export function getVenuePairIndices(teams: { teamType?: string }[]): {
  aPairs: PairIndex[]
  bPairs: PairIndex[]
} {
  const aPairs: PairIndex[] = []
  const bPairs: PairIndex[] = []

  for (const entry of getVenueMatchPattern(teams)) {
    const i = entry.home - 1
    const j = entry.away - 1
    if (i >= teams.length || j >= teams.length) continue
    ;(entry.isBMatch ? bPairs : aPairs).push([i, j])
  }

  return { aPairs, bPairs }
}

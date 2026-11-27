// 会場内 4 チームの試合パターン（並び順 → A戦/B戦）
import { describe, expect, it } from 'vitest'
import { getVenueMatchPattern, getVenuePairIndices } from './pattern'
import { getMatchPattern } from './constants'

type T = { teamType?: 'local' | 'invited' }
const L: T = { teamType: 'local' }
const I: T = { teamType: 'invited' }

/** 4 チームの並び順の全パターン（地元/招待の 16 通り） */
const ALL_COMPOSITIONS: T[][] = Array.from({ length: 16 }, (_, bits) =>
  [0, 1, 2, 3].map((pos) => ((bits >> pos) & 1 ? L : I))
)

const label = (teams: T[]) => teams.map((t) => (t.teamType === 'local' ? '地' : '招')).join('')

/** 位置（0 始まり）ごとの A戦・B戦の回数 */
function countPerPosition(teams: T[]) {
  const a = [0, 0, 0, 0]
  const b = [0, 0, 0, 0]
  for (const e of getVenueMatchPattern(teams)) {
    const target = e.isBMatch ? b : a
    target[e.home - 1]++
    target[e.away - 1]++
  }
  return { a, b }
}

describe('getVenueMatchPattern', () => {
  it.each(ALL_COMPOSITIONS.map((c) => [label(c), c] as const))(
    '%s: 6 枠・A戦 4＋B戦 2・B戦は枠 3 と 6・自チーム対戦なし',
    (_l, teams) => {
      const p = getVenueMatchPattern(teams)
      expect(p.map((e) => e.slot)).toEqual([1, 2, 3, 4, 5, 6])
      expect(p.filter((e) => e.isBMatch).map((e) => e.slot)).toEqual([3, 6])
      expect(p.every((e) => e.home !== e.away)).toBe(true)
      expect(p.every((e) => e.home >= 1 && e.home <= 4 && e.away >= 1 && e.away <= 4)).toBe(true)
    }
  )

  it.each(ALL_COMPOSITIONS.map((c) => [label(c), c] as const))(
    '%s: どのチームも A戦はちょうど 2 試合、A戦→A戦の連戦（枠 1→2・4→5）が無い',
    (_l, teams) => {
      expect(countPerPosition(teams).a).toEqual([2, 2, 2, 2])
      const p = getVenueMatchPattern(teams)
      const inSlot = (slot: number) => {
        const e = p.find((x) => x.slot === slot)!
        return [e.home, e.away]
      }
      for (const [s1, s2] of [
        [1, 2],
        [4, 5],
      ]) {
        const first = inSlot(s1)
        expect(inSlot(s2).some((t) => first.includes(t))).toBe(false)
      }
    }
  )

  it('地元 2＋招待 2: A戦は 4 試合とも地元 対 招待（地元同士・招待同士は A戦にも B戦にも入らない）', () => {
    for (const teams of ALL_COMPOSITIONS.filter((c) => c.filter((t) => t === L).length === 2)) {
      for (const e of getVenueMatchPattern(teams)) {
        const types = [teams[e.home - 1].teamType, teams[e.away - 1].teamType].sort()
        expect(types).toEqual(['invited', 'local'])
      }
      // B戦は全員 1 回ずつ
      expect(countPerPosition(teams).b).toEqual([1, 1, 1, 1])
    }
  })

  it('地元 0・地元 4・4 チームでない場合は標準パターン B', () => {
    expect(getVenueMatchPattern([I, I, I, I])).toEqual(getMatchPattern('B'))
    expect(getVenueMatchPattern([L, L, L, L])).toEqual(getMatchPattern('B'))
    expect(getVenueMatchPattern([L, I, I])).toEqual(getMatchPattern('B'))
    expect(getVenueMatchPattern([L, I, I, I, I])).toEqual(getMatchPattern('B'))
  })

  // 現状の動作の記録。仕様書 3.3-5「B戦 2 試合で 4 チーム全員が 1 回ずつ出場」とは食い違う。
  // 扱いはユーザー判断待ち（docs/fixes-2026-11-26.md「判断②」）。方針が決まったらこのテストごと直す。
  it('【現状の記録・判断②】地元 3＋招待 1 / 地元 1＋招待 3 では B戦の回数が偏る', () => {
    // 地元 3＋招待 1（並び: 地 地 地 招）→ 3 番目の地元校は B戦 0、招待校は B戦 2
    expect(countPerPosition([L, L, L, I]).b).toEqual([1, 1, 0, 2])
    // 地元 1＋招待 3（並び: 地 招 招 招）→ 3 番目の招待校は B戦 0、地元校は B戦 2
    expect(countPerPosition([L, I, I, I]).b).toEqual([2, 1, 1, 0])
  })
})

describe('getVenuePairIndices', () => {
  it('標準パターン B では A戦 = (1,2)(3,4)(2,3)(1,4)、B戦 = (1,3)(2,4)', () => {
    const { aPairs, bPairs } = getVenuePairIndices([I, I, I, I])
    const norm = (ps: [number, number][]) => ps.map(([i, j]) => (i < j ? `${i}-${j}` : `${j}-${i}`)).sort()
    expect(norm(aPairs)).toEqual(['0-1', '0-3', '1-2', '2-3'])
    expect(norm(bPairs)).toEqual(['0-2', '1-3'])
  })

  it('getVenueMatchPattern と必ず同じ組を返す（全 16 構成）', () => {
    for (const teams of ALL_COMPOSITIONS) {
      const p = getVenueMatchPattern(teams)
      const { aPairs, bPairs } = getVenuePairIndices(teams)
      expect(aPairs).toEqual(p.filter((e) => !e.isBMatch).map((e) => [e.home - 1, e.away - 1]))
      expect(bPairs).toEqual(p.filter((e) => e.isBMatch).map((e) => [e.home - 1, e.away - 1]))
    }
  })

  it('地元 1＋招待 3 で地元校が 2 番目にいると、(2,4) 番目のペアは B戦ではなく A戦になる（R-10 の原因）', () => {
    const { aPairs, bPairs } = getVenuePairIndices([I, L, I, I])
    const has = (ps: [number, number][], i: number, j: number) => ps.some(([x, y]) => (x === i && y === j) || (x === j && y === i))
    expect(has(aPairs, 1, 3)).toBe(true)
    expect(has(bPairs, 1, 3)).toBe(false)
  })

  it('3 チームしかいない会場では、4 番目を含む組を返さない', () => {
    const { aPairs, bPairs } = getVenuePairIndices([L, I, I])
    expect([...aPairs, ...bPairs].every(([i, j]) => i < 3 && j < 3)).toBe(true)
    expect(aPairs.length + bPairs.length).toBe(3)
  })
})

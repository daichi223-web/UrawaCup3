// 1リーグ制（会場配置ベース）の日程生成:
// 「最適化器が採点しているペア」と「実際に組まれる試合」が同じであることを確かめる。
//
// 2026-11 レビュー R-10: 最適化器は固定の並び（A戦 = (1,2)(3,4)(2,3)(1,4)）で採点・再戦禁止を
// 判定していたが、実際の試合は地元校/招待校の構成で別パターンに差し替えて作られていた。
// そのため、最適化器が「再戦なし」と報告した日程に、Day1/Day2 の A戦の再戦が入っていた。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  generateOptimalVenueAssignment,
  convertToVenueAssignmentInfos,
  generateVenueBasedSchedule,
  extractAMatchPairsFromAssignments,
  extractBMatchPairsFromAssignments,
  makePairKey,
  type TeamForAssignment,
  type GeneratedMatchWithBMatch,
} from './index'

const VENUE_IDS = [101, 102, 103, 104, 105, 106]
const VENUE_NAMES = new Map(VENUE_IDS.map((v) => [v, `会場${v}`]))
const VENUES = VENUE_IDS.map((v) => ({ id: v, name: `会場${v}` }))
const DAY1 = '2026-03-20'
const DAY2 = '2026-03-21'

/** 再現性のための疑似乱数（最適化器の 2 回目以降の試行は Math.random を使う） */
function seededRandom(seed: number) {
  let a = seed
  return () => {
    let t = (a += 0x6d2b79f5)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 24 チーム。ID 1〜localCount が地元校、残りが招待校 */
function makeTeams(localCount: number, withLeagueAndRegion: boolean): TeamForAssignment[] {
  const regions = ['埼玉', '東京', '神奈川', '千葉', '群馬', '静岡']
  return Array.from({ length: 24 }, (_, i) => {
    const id = i + 1
    return {
      id,
      name: `チーム${id}`,
      teamType: id <= localCount ? ('local' as const) : ('invited' as const),
      region: withLeagueAndRegion ? regions[id % 6] : undefined,
      leagueId: withLeagueAndRegion ? (id % 5) + 1 : undefined,
    }
  })
}

/** 日程管理画面の「予選リーグ日程生成」（1リーグ制）と同じ手順で 2 日分を生成する */
function generate(teams: TeamForAssignment[]) {
  const day1 = generateOptimalVenueAssignment(teams, VENUE_IDS, 4, {}, undefined, 5)
  const day2 = generateOptimalVenueAssignment(teams, VENUE_IDS, 4, {}, day1.assignments, 5)
  const schedule = generateVenueBasedSchedule(
    convertToVenueAssignmentInfos(day1.assignments, VENUE_NAMES, 1),
    convertToVenueAssignmentInfos(day2.assignments, VENUE_NAMES, 2),
    VENUES,
    DAY1,
    DAY2,
    {}
  )
  return { day1, day2, schedule }
}

const pairsOf = (matches: GeneratedMatchWithBMatch[], isBMatch: boolean) =>
  new Set(matches.filter((m) => m.isBMatch === isBMatch).map((m) => makePairKey(m.homeTeamId, m.awayTeamId)))

const sorted = (s: Set<string>) => [...s].sort()

describe('1リーグ制の日程生成: 最適化器と実際の試合の一致 [R-10]', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(Math, 'random').mockImplementation(seededRandom(20261126))
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // 修正前はどちらも「毎回」再戦が 1 組入っていた構成
  const fixtures: Array<[string, TeamForAssignment[]]> = [
    ['地元 9・招待 15（リーグ・地域の設定なし）', makeTeams(9, false)],
    ['地元 6・招待 18（リーグ・地域あり）', makeTeams(6, true)],
    ['地元 9・招待 15（リーグ・地域あり）', makeTeams(9, true)],
    ['地元 8・招待 16（リーグ・地域なし）', makeTeams(8, false)],
    ['地元 12・招待 12（全会場が地元 2＋招待 2）', makeTeams(12, false)],
    ['地元 0（全チーム招待扱い）', makeTeams(0, false)],
  ]

  describe.each(fixtures)('%s', (_label, teams) => {
    it('最適化器が「A戦」とみなしたペアが、実際に生成される A戦と一致する（Day1・Day2）', () => {
      const { day1, day2, schedule } = generate(teams)
      expect(sorted(extractAMatchPairsFromAssignments(day1.assignments))).toEqual(sorted(pairsOf(schedule.day1Matches, false)))
      expect(sorted(extractAMatchPairsFromAssignments(day2.assignments))).toEqual(sorted(pairsOf(schedule.day2Matches, false)))
    })

    it('最適化器が「B戦」とみなしたペアが、実際に生成される B戦と一致する（Day1・Day2）', () => {
      const { day1, day2, schedule } = generate(teams)
      expect(sorted(extractBMatchPairsFromAssignments(day1.assignments))).toEqual(sorted(pairsOf(schedule.day1Matches, true)))
      expect(sorted(extractBMatchPairsFromAssignments(day2.assignments))).toEqual(sorted(pairsOf(schedule.day2Matches, true)))
    })

    it('Day1 の A戦と同じカードが Day2 の A戦に無い（再戦はハード制約）', () => {
      const { day2, schedule } = generate(teams)
      const day1A = pairsOf(schedule.day1Matches, false)
      const rematches = sorted(pairsOf(schedule.day2Matches, false)).filter((p) => day1A.has(p))
      expect(rematches).toEqual([])
      // 最適化器の報告も 0（報告と実際が食い違わない）
      expect(day2.details.day1RepeatPairs).toBe(0)
    })

    it('最適化器が報告する違反件数（同リーグ・同地域・地元同士）が、実際の A戦の件数と一致する', () => {
      const { day1, day2, schedule } = generate(teams)
      const byId = new Map(teams.map((t) => [t.id, t]))
      const count = (matches: GeneratedMatchWithBMatch[]) => {
        let sameLeague = 0
        let sameRegion = 0
        let localVsLocal = 0
        for (const m of matches) {
          if (m.isBMatch) continue
          const h = byId.get(m.homeTeamId)!
          const a = byId.get(m.awayTeamId)!
          if (h.leagueId && a.leagueId && h.leagueId === a.leagueId) sameLeague++
          if (h.region && a.region && h.region === a.region) sameRegion++
          if (h.teamType === 'local' && a.teamType === 'local') localVsLocal++
        }
        return { sameLeague, sameRegion, localVsLocal }
      }
      for (const [result, matches] of [
        [day1, schedule.day1Matches],
        [day2, schedule.day2Matches],
      ] as const) {
        expect({
          sameLeague: result.details.sameLeaguePairs,
          sameRegion: result.details.sameRegionPairs,
          localVsLocal: result.details.localVsLocalPairs,
        }).toEqual(count(matches))
      }
    })

    it('全チームが 1 日 2 試合ずつ A戦を行い（2 日で 4 試合）、A戦どうしの連戦が無い', () => {
      const { schedule } = generate(teams)
      expect(schedule.warnings).toEqual([])
      for (const dayMatches of [schedule.day1Matches, schedule.day2Matches]) {
        const aCount = new Map<number, number>()
        const slotsByTeam = new Map<number, number[]>()
        for (const m of dayMatches) {
          if (m.isBMatch) continue
          for (const id of [m.homeTeamId, m.awayTeamId]) {
            aCount.set(id, (aCount.get(id) ?? 0) + 1)
            slotsByTeam.set(id, [...(slotsByTeam.get(id) ?? []), m.slot])
          }
        }
        expect(aCount.size).toBe(24)
        expect([...aCount.values()].every((n) => n === 2)).toBe(true)
        // 仕様書 3.4: 連戦は A戦→A戦（枠 1→2、4→5）のみ。B戦の枠（3・6）は空き扱い
        for (const slots of slotsByTeam.values()) {
          const [s1, s2] = slots.sort((x, y) => x - y)
          expect(s2 - s1).toBeGreaterThan(1)
        }
      }
    })

    it('同じ時刻に同じチームが 2 試合入っていない（会場をまたいでも）', () => {
      const { schedule } = generate(teams)
      const seen = new Set<string>()
      for (const m of schedule.matches) {
        for (const id of [m.homeTeamId, m.awayTeamId]) {
          const key = `${m.matchDate} ${m.matchTime} ${id}`
          expect(seen.has(key)).toBe(false)
          seen.add(key)
        }
      }
    })
  })
})

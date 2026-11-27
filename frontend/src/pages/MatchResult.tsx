/**
 * 試合結果入力画面
 * スコア・得点者の入力
 */

import { useState, useEffect, useCallback } from 'react';
import { matchApi, type MatchScoreInput } from '@/features/matches';
import { MatchWithDetails, Goal } from '@shared/types';
import { Modal } from '@/components/ui/Modal';

// API から返される拡張 Goal 型
interface ExtendedGoal extends Goal {
  jerseyNumber?: number | null;
  scorerName?: string;
}
import toast from 'react-hot-toast';
import { playerApi, type PlayerSuggestion } from '@/features/players';
import { ChevronDown, Minus, Plus } from 'lucide-react';
import type { Player } from '@/features/players/types';

// 得点入力用の型
interface GoalInput {
  id: string;
  teamId: number;
  teamType: 'home' | 'away';
  minute: number;
  half: 1 | 2;
  scorerNumber: string;
  scorerName: string;
  playerId: number | null;
  isOwnGoal: boolean;
  assistName: string;
  assistNumber: string;
  assistPlayerId: number | null;
}

// モバイル対応スコア入力コンポーネント
interface ScoreInputProps {
  value: string;
  onChange: (value: string) => void;
  label?: string;
}

function ScoreInput({ value, onChange, label }: ScoreInputProps) {
  const numValue = parseInt(value) || 0;

  const increment = () => {
    onChange(String(Math.min(99, numValue + 1)));
  };

  const decrement = () => {
    onChange(String(Math.max(0, numValue - 1)));
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    // 空欄または数字のみ許可
    if (val === '' || /^\d{0,2}$/.test(val)) {
      onChange(val);
    }
  };

  const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
    // タップ時に全選択
    e.target.select();
  };

  return (
    <div className="flex flex-col items-center gap-1">
      {label && <span className="text-xs text-gray-500">{label}</span>}
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={decrement}
          className="w-10 h-10 flex items-center justify-center bg-gray-200 hover:bg-gray-300 active:bg-gray-400 rounded-lg transition-colors touch-manipulation"
          aria-label="減らす"
        >
          <Minus className="w-5 h-5" />
        </button>
        <input
          type="text"
          inputMode="numeric"
          pattern="[0-9]*"
          className="w-14 h-12 text-center text-2xl font-bold border-2 border-gray-300 rounded-lg focus:border-primary-500 focus:outline-none"
          value={value}
          onChange={handleInputChange}
          onFocus={handleFocus}
          onClick={(e) => (e.target as HTMLInputElement).select()}
        />
        <button
          type="button"
          onClick={increment}
          className="w-10 h-10 flex items-center justify-center bg-primary-100 hover:bg-primary-200 active:bg-primary-300 text-primary-700 rounded-lg transition-colors touch-manipulation"
          aria-label="増やす"
        >
          <Plus className="w-5 h-5" />
        </button>
      </div>
    </div>
  );
}

function MatchResult() {
  const [matches, setMatches] = useState<MatchWithDetails[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Filters
  const [dateFilter, setDateFilter] = useState('');
  const [venueFilter, setVenueFilter] = useState('');

  // 動的データ
  const [availableDates, setAvailableDates] = useState<string[]>([]);
  const [availableVenues, setAvailableVenues] = useState<{id: number, name: string}[]>([]);
  const [statusFilter, setStatusFilter] = useState('');

  // Modal state
  const [showModal, setShowModal] = useState(false);
  const [selectedMatch, setSelectedMatch] = useState<MatchWithDetails | null>(null);
  // スコアを文字列で管理（空欄許可）
  const [scoreForm, setScoreForm] = useState({
    homeScoreHalf1: '0',
    homeScoreHalf2: '0',
    awayScoreHalf1: '0',
    awayScoreHalf2: '0',
    homePK: '0',
    awayPK: '0',
    hasPenaltyShootout: false,
  });

  // 得点者入力
  const [goals, setGoals] = useState<GoalInput[]>([]);
  const [suggestions, setSuggestions] = useState<PlayerSuggestion[]>([]);
  const [activeGoalId, setActiveGoalId] = useState<string | null>(null);
  // 選手一覧ドロップダウン用
  const [teamRosters, setTeamRosters] = useState<Record<number, Player[]>>({});
  const [rosterDropdownGoalId, setRosterDropdownGoalId] = useState<string | null>(null);

  // 初回: 全試合を取得して日付・会場リストを抽出
  useEffect(() => {
    const loadInitialData = async () => {
      setLoading(true);
      try {
        const data = await matchApi.getMatches({});
        const allMatches = data.matches;

        // 日付リストを抽出（重複排除・ソート）
        const dates = [...new Set(allMatches.map(m => m.matchDate))].sort((a, b) => (a ?? '').localeCompare(b ?? ''));
        setAvailableDates(dates);

        // 会場リストを抽出（重複排除）
        const venueMap = new Map<number, string>();
        allMatches.forEach(m => {
          if (m.venue?.id && m.venue?.name) {
            venueMap.set(m.venue.id, m.venue.name);
          }
        });
        setAvailableVenues(Array.from(venueMap.entries()).map(([id, name]) => ({ id, name })));

        setMatches(allMatches);
      } catch (err) {
        console.error(err);
        setError('試合データの取得に失敗しました');
      } finally {
        setLoading(false);
      }
    };
    loadInitialData();
  }, []);

  // フィルター変更時: 再取得
  useEffect(() => {
    if (availableDates.length === 0) return; // 初回ロード前はスキップ
    fetchMatches();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateFilter, venueFilter, statusFilter]);

  const fetchMatches = async () => {
    setLoading(true);
    setError(null);
    try {
      const params: Record<string, unknown> = {};

      // 日付フィルター
      if (dateFilter) {
        params.match_date = dateFilter;
      }

      // 会場フィルター
      if (venueFilter) {
        params.venue_id = parseInt(venueFilter);
      }

      // ステータスフィルター
      if (statusFilter === 'pending') {
        params.status = 'scheduled';
      } else if (statusFilter === 'completed') {
        params.status = 'completed';
      }

      const data = await matchApi.getMatches(params);
      setMatches(data.matches);
    } catch (err: unknown) {
      console.error(err);
      setError('試合データの取得に失敗しました');
    } finally {
      setLoading(false);
    }
  };

  // 結果入力モーダルを開く
  const openScoreModal = (match: MatchWithDetails) => {
    setSelectedMatch(match);
    setScoreForm({
      homeScoreHalf1: String(match.homeScoreHalf1 ?? 0),
      homeScoreHalf2: String(match.homeScoreHalf2 ?? 0),
      awayScoreHalf1: String(match.awayScoreHalf1 ?? 0),
      awayScoreHalf2: String(match.awayScoreHalf2 ?? 0),
      homePK: String(match.homePK ?? 0),
      awayPK: String(match.awayPK ?? 0),
      hasPenaltyShootout: match.hasPenaltyShootout ?? false,
    });
    // 既存の得点をGoalInput形式に変換
    const existingGoals: GoalInput[] = (match.goals || []).map((g: ExtendedGoal & { assist_player_name?: string; assist_jersey_number?: number; assist_player_id?: number }, idx: number) => ({
      id: `existing-${idx}`,
      teamId: g.teamId,
      teamType: g.teamId === match.homeTeamId ? 'home' : 'away',
      minute: g.minute,
      half: g.half,
      scorerNumber: g.jerseyNumber ? String(g.jerseyNumber) : '',
      scorerName: g.scorerName || g.playerName || "",
      playerId: g.playerId ?? null,
      isOwnGoal: g.isOwnGoal ?? false,
      assistName: g.assist_player_name || '',
      assistNumber: g.assist_jersey_number ? String(g.assist_jersey_number) : '',
      assistPlayerId: g.assist_player_id ?? null,
    }));
    setGoals(existingGoals);
    setSuggestions([]);
    setActiveGoalId(null);
    setRosterDropdownGoalId(null);
    setShowModal(true);
    // 両チームの選手一覧を事前ロード
    const loadRosters = async () => {
      const rosters: Record<number, Player[]> = {};
      try {
        if (match.homeTeamId) {
          rosters[match.homeTeamId] = await playerApi.getByTeam(match.homeTeamId);
        }
        if (match.awayTeamId && match.awayTeamId !== match.homeTeamId) {
          rosters[match.awayTeamId] = await playerApi.getByTeam(match.awayTeamId);
        }
      } catch (err) {
        console.error('Failed to load rosters:', err);
      }
      setTeamRosters(rosters);
    };
    loadRosters();
  };

  // 得点を追加
  const addGoal = () => {
    const newGoal: GoalInput = {
      id: `new-${Date.now()}`,
      teamId: selectedMatch?.homeTeamId || 0,
      teamType: 'home',
      minute: 1,
      half: 1,
      scorerNumber: '',
      scorerName: '',
      playerId: null,
      isOwnGoal: false,
      assistName: '',
      assistNumber: '',
      assistPlayerId: null,
    };
    setGoals(prev => [...prev, newGoal]);
  };

  // 得点を削除
  const removeGoal = (id: string) => {
    setGoals(prev => prev.filter(g => g.id !== id));
  };

  // 得点を更新
  const updateGoal = (id: string, updates: Partial<GoalInput>) => {
    setGoals(prev => prev.map(g => {
      if (g.id !== id) return g;
      const updated = { ...g, ...updates };
      if (updates.teamType && selectedMatch) {
        updated.teamId = updates.teamType === 'home' ? selectedMatch.homeTeamId : selectedMatch.awayTeamId;
      }
      return updated;
    }));
  };

  // 選手サジェスト検索
  const searchPlayers = useCallback(async (goalId: string, query: string) => {
    if (!selectedMatch || query.length < 1) {
      setSuggestions([]);
      return;
    }
    const goal = goals.find(g => g.id === goalId);
    if (!goal) return;
    try {
      const results = await playerApi.suggest(goal.teamId, query);
      setSuggestions(results);
      setActiveGoalId(goalId);
    } catch (err) {
      console.error('Failed to fetch suggestions:', err);
      setSuggestions([]);
    }
  }, [selectedMatch, goals]);

  // サジェストを選択
  const selectSuggestion = (goalId: string, suggestion: PlayerSuggestion) => {
    updateGoal(goalId, {
      scorerNumber: suggestion.number ? String(suggestion.number) : '',
      scorerName: suggestion.name,
      playerId: suggestion.id,
    });
    setSuggestions([]);
    setActiveGoalId(null);
  };

  // スコアを保存
  const handleSaveScore = async () => {
    if (!selectedMatch) return;

    setSaving(true);
    try {
      const scoreData: MatchScoreInput = {
        homeScoreHalf1: parseInt(scoreForm.homeScoreHalf1) || 0,
        homeScoreHalf2: parseInt(scoreForm.homeScoreHalf2) || 0,
        awayScoreHalf1: parseInt(scoreForm.awayScoreHalf1) || 0,
        awayScoreHalf2: parseInt(scoreForm.awayScoreHalf2) || 0,
        hasPenaltyShootout: scoreForm.hasPenaltyShootout,
        goals: goals.map(g => ({
          teamId: g.teamId,
          playerId: g.playerId,
          scorerName: g.scorerName || "",
          jerseyNumber: g.scorerNumber ? parseInt(g.scorerNumber) : null,
          minute: g.minute,
          half: g.half,
          isOwnGoal: g.isOwnGoal,
          assistPlayerId: g.assistPlayerId,
          assistPlayerName: g.assistName || null,
          assistJerseyNumber: g.assistNumber ? parseInt(g.assistNumber) : null,
        })),
      };

      if (scoreForm.hasPenaltyShootout) {
        scoreData.homePk = parseInt(scoreForm.homePK) || 0;
        scoreData.awayPk = parseInt(scoreForm.awayPK) || 0;
        // PK 戦の入力ミスは保存前に知らせる（DB 関数 save_match_result も同じ検査をする）
        const homeSum = scoreData.homeScoreHalf1 + scoreData.homeScoreHalf2;
        const awaySum = scoreData.awayScoreHalf1 + scoreData.awayScoreHalf2;
        if (homeSum !== awaySum) {
          toast.error('PK戦は前後半の合計が同点のときだけ入力できます。スコアを確認するか、PK戦のチェックを外してください');
          return;
        }
        if (scoreData.homePk === scoreData.awayPk) {
          toast.error('PK戦のスコアが同数です。勝敗が決まるスコアを入力してください');
          return;
        }
      }

      // 画面を開いた時点の更新時刻を渡す。他の端末が先に同じ試合を更新していたら DB が拒否する
      await matchApi.updateScore(selectedMatch.id, scoreData, {
        expectedUpdatedAt: selectedMatch.updatedAt || null,
      });

      // 試合リストを更新
      const homeScoreHalf1 = parseInt(scoreForm.homeScoreHalf1) || 0;
      const homeScoreHalf2 = parseInt(scoreForm.homeScoreHalf2) || 0;
      const awayScoreHalf1 = parseInt(scoreForm.awayScoreHalf1) || 0;
      const awayScoreHalf2 = parseInt(scoreForm.awayScoreHalf2) || 0;

      const updatedMatches = matches.map(m => {
        if (m.id === selectedMatch.id) {
          return {
            ...m,
            homeScoreHalf1,
            homeScoreHalf2,
            awayScoreHalf1,
            awayScoreHalf2,
            homeScoreTotal: homeScoreHalf1 + homeScoreHalf2,
            awayScoreTotal: awayScoreHalf1 + awayScoreHalf2,
            homePK: parseInt(scoreForm.homePK) || 0,
            awayPK: parseInt(scoreForm.awayPK) || 0,
            hasPenaltyShootout: scoreForm.hasPenaltyShootout,
            status: 'completed' as const,
          };
        }
        return m;
      });
      setMatches(updatedMatches);

      // 保存後にDBから最新データを再取得（得点者・アシスト含む）
      await fetchMatches();

      setShowModal(false);
      toast.success('試合結果を保存しました');
    } catch (err: unknown) {
      console.error(err);
      const message = err instanceof Error ? err.message : '保存に失敗しました';
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  // 合計得点を計算
  const homeTotal = (parseInt(scoreForm.homeScoreHalf1) || 0) + (parseInt(scoreForm.homeScoreHalf2) || 0);
  const awayTotal = (parseInt(scoreForm.awayScoreHalf1) || 0) + (parseInt(scoreForm.awayScoreHalf2) || 0);

  return (
    <div className="space-y-6">
      {/* ページヘッダー */}
      <div>
        <h1 className="text-2xl font-bold text-gray-900">試合結果入力</h1>
        <p className="text-gray-600 mt-1">
          試合のスコアと得点者を入力します
        </p>
      </div>

      {/* フィルター */}
      <div className="card">
        <div className="card-body">
          <div className="flex flex-col md:flex-row gap-4">
            <div className="flex-1">
              <label className="form-label">日付</label>
              <select
                className="form-input"
                value={dateFilter}
                onChange={(e) => setDateFilter(e.target.value)}
              >
                <option value="">全日程</option>
                {availableDates.map((date, idx) => (
                  <option key={date} value={date}>
                    Day{idx + 1} ({date})
                  </option>
                ))}
              </select>
            </div>
            <div className="flex-1">
              <label className="form-label">会場</label>
              <select
                className="form-input"
                value={venueFilter}
                onChange={(e) => setVenueFilter(e.target.value)}
              >
                <option value="">全会場</option>
                {availableVenues.map((venue) => (
                  <option key={venue.id} value={venue.id}>
                    {venue.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex-1">
              <label className="form-label">状態</label>
              <select
                className="form-input"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="">すべて</option>
                <option value="pending">未入力</option>
                <option value="completed">入力済み</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      {/* 試合一覧 */}
      <div className="space-y-4">
        {loading ? (
          <p className="text-center py-8 text-gray-500">読み込み中...</p>
        ) : error ? (
          <p className="text-center py-8 text-red-500">{error}</p>
        ) : matches.length === 0 ? (
          <p className="text-center py-8 text-gray-500">
            試合データがありません。日程を生成してください。
          </p>
        ) : (
          <div className="grid gap-4">
            {matches.map((match) => (
              <div key={match.id} className="card hover:shadow-md transition-shadow">
                <div className="card-body p-4">
                  <div className="flex items-center justify-between">
                    <div className="text-sm text-gray-500">
                      {match.matchOrder}試合目 {match.matchTime?.substring(0, 5)} @ {match.venue?.name}
                    </div>
                    <div className={`px-2 py-1 rounded text-xs font-medium ${match.status === 'completed' ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-800'}`}>
                      {match.status === 'completed' ? '完了' : '未入力'}
                    </div>
                  </div>

                  {/* スコアボード（縦型レイアウト） */}
                  <div className="mt-3">
                    {match.status === 'completed' ? (
                      <div className="flex items-stretch">
                        {/* ホームチーム名 + 合計得点 */}
                        <div className="flex-1 flex items-center justify-end gap-2">
                          <span className="font-bold text-lg">{match.homeTeam?.name}</span>
                          <span className="text-2xl font-bold text-primary-600 min-w-[2rem] text-center">
                            {match.homeScoreTotal ?? '-'}
                          </span>
                        </div>

                        {/* 中央: 前後半スコア */}
                        <div className="mx-4 text-center min-w-[100px]">
                          <div className="flex items-center justify-center gap-2 text-sm">
                            <span className="text-gray-500 w-8 text-right">{match.homeScoreHalf1 ?? 0}</span>
                            <span className="text-gray-400 text-xs">前半</span>
                            <span className="text-gray-500 w-8 text-left">{match.awayScoreHalf1 ?? 0}</span>
                          </div>
                          <div className="flex items-center justify-center gap-2 text-sm">
                            <span className="text-gray-500 w-8 text-right">{match.homeScoreHalf2 ?? 0}</span>
                            <span className="text-gray-400 text-xs">後半</span>
                            <span className="text-gray-500 w-8 text-left">{match.awayScoreHalf2 ?? 0}</span>
                          </div>
                          {/* PK戦結果（ある場合のみ表示） */}
                          {match.hasPenaltyShootout && (
                            <div className="flex items-center justify-center gap-2 text-sm mt-1">
                              <span className="text-orange-600 w-8 text-right font-medium">{match.homePK ?? 0}</span>
                              <span className="text-orange-600 text-xs font-medium">PK</span>
                              <span className="text-orange-600 w-8 text-left font-medium">{match.awayPK ?? 0}</span>
                            </div>
                          )}
                        </div>

                        {/* アウェイチーム得点 + 名前 */}
                        <div className="flex-1 flex items-center justify-start gap-2">
                          <span className="text-2xl font-bold text-primary-600 min-w-[2rem] text-center">
                            {match.awayScoreTotal ?? '-'}
                          </span>
                          <span className="font-bold text-lg">{match.awayTeam?.name}</span>
                        </div>
                      </div>
                    ) : (
                      /* 未入力時のシンプル表示 */
                      <div className="flex items-center justify-between">
                        <div className="flex-1 text-right font-bold text-lg">
                          {match.homeTeam?.name}
                        </div>
                        <div className="mx-4 text-2xl font-bold bg-gray-100 px-4 py-1 rounded">
                          - vs -
                        </div>
                        <div className="flex-1 text-left font-bold text-lg">
                          {match.awayTeam?.name}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="mt-4 text-right">
                    <button
                      className="btn-primary text-sm px-4 py-2"
                      onClick={() => openScoreModal(match)}
                    >
                      {match.status === 'completed' ? '修正' : '結果入力'}
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 結果入力モーダル */}
      <Modal
        isOpen={showModal}
        onClose={() => setShowModal(false)}
        title="試合結果入力"
      >
        {selectedMatch && (
          <div className="space-y-6">
            {/* 試合情報 */}
            <div className="text-center text-sm text-gray-500">
              {selectedMatch.matchDate} {selectedMatch.matchTime?.substring(0, 5)} @ {selectedMatch.venue?.name}
            </div>

            {/* チーム名とスコア表示 */}
            <div className="flex items-center justify-center gap-4">
              <div className="text-center flex-1">
                <div className="font-bold text-lg">{selectedMatch.homeTeam?.name}</div>
                <div className="text-3xl font-bold text-primary-600 mt-2">
                  {homeTotal}
                </div>
              </div>
              <div className="text-2xl text-gray-400">vs</div>
              <div className="text-center flex-1">
                <div className="font-bold text-lg">{selectedMatch.awayTeam?.name}</div>
                <div className="text-3xl font-bold text-primary-600 mt-2">
                  {awayTotal}
                </div>
              </div>
            </div>

            {/* 前半スコア */}
            <div className="border rounded-lg p-4">
              <h4 className="font-medium text-gray-700 mb-3 text-center">前半</h4>
              <div className="flex items-center justify-center gap-4">
                <ScoreInput
                  value={scoreForm.homeScoreHalf1}
                  onChange={(v) => setScoreForm(prev => ({ ...prev, homeScoreHalf1: v }))}
                />
                <span className="text-2xl text-gray-400">-</span>
                <ScoreInput
                  value={scoreForm.awayScoreHalf1}
                  onChange={(v) => setScoreForm(prev => ({ ...prev, awayScoreHalf1: v }))}
                />
              </div>
            </div>

            {/* 後半スコア */}
            <div className="border rounded-lg p-4">
              <h4 className="font-medium text-gray-700 mb-3 text-center">後半</h4>
              <div className="flex items-center justify-center gap-4">
                <ScoreInput
                  value={scoreForm.homeScoreHalf2}
                  onChange={(v) => setScoreForm(prev => ({ ...prev, homeScoreHalf2: v }))}
                />
                <span className="text-2xl text-gray-400">-</span>
                <ScoreInput
                  value={scoreForm.awayScoreHalf2}
                  onChange={(v) => setScoreForm(prev => ({ ...prev, awayScoreHalf2: v }))}
                />
              </div>
            </div>

            {/* PK戦 */}
            <div className="border rounded-lg p-4">
              <div className="flex items-center justify-center gap-2 mb-3">
                <input
                  type="checkbox"
                  id="hasPK"
                  checked={scoreForm.hasPenaltyShootout}
                  onChange={(e) => setScoreForm(prev => ({ ...prev, hasPenaltyShootout: e.target.checked }))}
                  className="h-5 w-5 rounded border-gray-300 text-primary-600"
                />
                <label htmlFor="hasPK" className="font-medium text-gray-700">
                  PK戦
                </label>
              </div>
              {scoreForm.hasPenaltyShootout && (
                <div className="flex items-center justify-center gap-4">
                  <ScoreInput
                    value={scoreForm.homePK}
                    onChange={(v) => setScoreForm(prev => ({ ...prev, homePK: v }))}
                  />
                  <span className="text-2xl text-gray-400">-</span>
                  <ScoreInput
                    value={scoreForm.awayPK}
                    onChange={(v) => setScoreForm(prev => ({ ...prev, awayPK: v }))}
                  />
                </div>
              )}
            </div>

            {/* 得点者入力 */}
            <div className="border rounded-lg p-4">
              <div className="flex items-center justify-between mb-3">
                <h4 className="font-medium text-gray-700">得点者</h4>
                <button type="button" className="text-sm text-primary-600 hover:text-primary-800 px-3 py-1 bg-primary-50 rounded-lg" onClick={addGoal}>+ 追加</button>
              </div>
              {goals.length === 0 ? (
                <p className="text-sm text-gray-500 text-center py-2">得点者を追加してください</p>
              ) : (
                <div className="space-y-3">
                  {goals.map((goal) => (
                    <div key={goal.id} className="p-2 bg-gray-50 rounded space-y-2">
                      <div className="flex flex-wrap items-start gap-2">
                      <div className="w-16">
                        <input
                          type="text"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          className="form-input text-center text-sm w-full"
                          value={goal.minute}
                          onChange={(e) => updateGoal(goal.id, { minute: parseInt(e.target.value) || 0 })}
                          onFocus={(e) => e.target.select()}
                          placeholder="分"
                        />
                      </div>
                      <select className="form-input text-sm flex-1 min-w-[100px]" value={goal.teamType}
                        onChange={(e) => { updateGoal(goal.id, { teamType: e.target.value as 'home' | 'away' }); setRosterDropdownGoalId(null); }}>
                        <option value="home">{selectedMatch?.homeTeam?.name}</option>
                        <option value="away">{selectedMatch?.awayTeam?.name}</option>
                      </select>
                      <div className="flex-1 min-w-[140px] relative">
                        <div className="flex gap-1">
                          {/* 背番号入力 */}
                          <input
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            className="form-input text-sm w-14 text-center"
                            value={goal.scorerNumber}
                            onChange={(e) => {
                              const next = e.target.value.replace(/\D/g, '').slice(0, 3);
                              updateGoal(goal.id, { scorerNumber: next, playerId: null });
                              if (next) searchPlayers(goal.id, next);
                              setRosterDropdownGoalId(null);
                            }}
                            onFocus={(e) => { e.target.select(); setRosterDropdownGoalId(null); }}
                            placeholder="#"
                          />
                          {/* 得点者名入力 */}
                          <input
                            type="text"
                            className="form-input text-sm flex-1 min-w-0"
                            value={goal.scorerName}
                            onChange={(e) => {
                              updateGoal(goal.id, { scorerName: e.target.value, playerId: null });
                              if (!goal.scorerNumber) searchPlayers(goal.id, e.target.value);
                              setRosterDropdownGoalId(null);
                            }}
                            onFocus={() => setRosterDropdownGoalId(null)}
                            placeholder="得点者名"
                          />
                          {/* 選手一覧ドロップダウン */}
                          <button
                            type="button"
                            className="form-input text-sm w-8 flex items-center justify-center px-0 text-gray-500 hover:text-gray-800 hover:bg-gray-100"
                            onClick={() => {
                              setSuggestions([]);
                              setActiveGoalId(null);
                              setRosterDropdownGoalId(rosterDropdownGoalId === goal.id ? null : goal.id);
                            }}
                            title="選手一覧から選択"
                          >
                            <ChevronDown className="w-4 h-4" />
                          </button>
                        </div>
                        {/* サジェスト（入力検索結果） */}
                        {activeGoalId === goal.id && suggestions.length > 0 && (
                          <div className="absolute z-10 w-full mt-1 bg-white border border-gray-200 rounded-lg shadow-lg max-h-40 overflow-y-auto">
                            {suggestions.map((s) => (
                              <button key={s.id} type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-gray-100"
                                onClick={() => { selectSuggestion(goal.id, s); setRosterDropdownGoalId(null); }}>#{s.number} {s.name}</button>
                            ))}
                          </div>
                        )}
                        {/* 選手一覧ドロップダウン */}
                        {rosterDropdownGoalId === goal.id && (teamRosters[goal.teamId] || []).length > 0 && (
                          <div className="absolute z-10 w-full mt-1 bg-white border border-gray-200 rounded-lg shadow-lg max-h-52 overflow-y-auto">
                            {(teamRosters[goal.teamId] || []).map((p) => (
                              <button
                                key={p.id}
                                type="button"
                                className={`w-full px-3 py-1.5 text-left text-sm hover:bg-primary-50 flex items-center gap-2 ${goal.playerId === p.id ? 'bg-primary-100 font-medium' : ''}`}
                                onClick={() => {
                                  updateGoal(goal.id, {
                                    scorerNumber: p.number ? String(p.number) : '',
                                    scorerName: p.name,
                                    playerId: p.id,
                                  });
                                  setRosterDropdownGoalId(null);
                                }}
                              >
                                <span className="text-gray-400 w-8 text-right">{p.number ?? '-'}</span>
                                <span>{p.name}</span>
                                {p.position && <span className="text-xs text-gray-400 ml-auto">{p.position}</span>}
                              </button>
                            ))}
                          </div>
                        )}
                        {rosterDropdownGoalId === goal.id && (teamRosters[goal.teamId] || []).length === 0 && (
                          <div className="absolute z-10 w-full mt-1 bg-white border border-gray-200 rounded-lg shadow-lg p-3 text-sm text-gray-500 text-center">
                            選手が登録されていません
                          </div>
                        )}
                      </div>
                      <label className="flex items-center gap-1 text-sm text-gray-600 whitespace-nowrap">
                        <input type="checkbox" checked={goal.isOwnGoal}
                          onChange={(e) => updateGoal(goal.id, { isOwnGoal: e.target.checked })}
                          className="h-4 w-4 rounded border-gray-300 text-primary-600" />OG
                      </label>
                      <button type="button" className="text-red-500 hover:text-red-700 p-1 text-lg" onClick={() => removeGoal(goal.id)}>×</button>
                      </div>
                      {/* アシスト入力行 */}
                      <div className="flex items-center gap-2 pl-16">
                        <span className="text-xs text-gray-400 whitespace-nowrap">Assist:</span>
                        <input
                          type="text"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          className="form-input text-sm w-14 text-center"
                          value={goal.assistNumber}
                          onChange={(e) => {
                            const next = e.target.value.replace(/\D/g, '').slice(0, 3);
                            updateGoal(goal.id, { assistNumber: next, assistPlayerId: null });
                          }}
                          onFocus={(e) => e.target.select()}
                          placeholder="#"
                        />
                        <div className="flex-1 relative">
                          <input
                            type="text"
                            className="form-input text-sm w-full"
                            value={goal.assistName}
                            onChange={(e) => updateGoal(goal.id, { assistName: e.target.value, assistPlayerId: null })}
                            placeholder="アシスト（任意）"
                          />
                        </div>
                        {/* アシスト選手一覧ドロップダウン */}
                        {(teamRosters[goal.teamId] || []).length > 0 && (
                          <select
                            className="form-input text-sm w-auto"
                            value={goal.assistPlayerId ?? ''}
                            onChange={(e) => {
                              const pid = e.target.value ? parseInt(e.target.value) : null;
                              if (pid) {
                                const p = (teamRosters[goal.teamId] || []).find(pl => pl.id === pid);
                                if (p) {
                                  updateGoal(goal.id, {
                                    assistName: p.name,
                                    assistNumber: p.number ? String(p.number) : '',
                                    assistPlayerId: p.id,
                                  });
                                }
                              } else {
                                updateGoal(goal.id, { assistName: '', assistNumber: '', assistPlayerId: null });
                              }
                            }}
                          >
                            <option value="">選択</option>
                            {(teamRosters[goal.teamId] || []).map(p => (
                              <option key={p.id} value={p.id}>#{p.number ?? '-'} {p.name}</option>
                            ))}
                          </select>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* ボタン */}
            <div className="flex justify-between pt-4">
              <button
                className="text-sm text-red-500 hover:text-red-700 px-3 py-1.5"
                onClick={async () => {
                  if (!selectedMatch) return;
                  if (!confirm('この試合の結果をリセットしますか？スコアと得点者が削除されます。')) return;
                  setSaving(true);
                  try {
                    // スコア・PK・得点者の削除を DB 関数 1 回で行う（順位表も DB が直す）。
                    // 失敗（担当外の会場など）は例外になるので、成功と表示してしまうことがない。
                    // 保存と同じく、一覧を読み込んだ時点の更新時刻を渡す（他の端末が先に更新していたら拒否される）
                    await matchApi.resetResult(selectedMatch.id, {
                      expectedUpdatedAt: selectedMatch.updatedAt || null,
                    });
                    await fetchMatches();
                    setShowModal(false);
                    toast.success('結果をリセットしました');
                  } catch (err) {
                    console.error(err);
                    toast.error(err instanceof Error ? err.message : 'リセットに失敗しました');
                  } finally {
                    setSaving(false);
                  }
                }}
                disabled={saving}
              >
                結果をリセット
              </button>
              <div className="flex gap-3">
                <button
                  className="btn-secondary"
                  onClick={() => setShowModal(false)}
                >
                  キャンセル
                </button>
                <button
                  className="btn-primary"
                  onClick={handleSaveScore}
                  disabled={saving}
                >
                  {saving ? '保存中...' : '保存'}
                </button>
              </div>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

export default MatchResult

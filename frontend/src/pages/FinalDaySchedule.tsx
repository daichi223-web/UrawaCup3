// src/pages/FinalDaySchedule.tsx
// 最終日組み合わせ画面（クリック入れ替え方式）

import { useState, useMemo, useRef } from 'react';
import { RefreshCw, Save, Calendar } from 'lucide-react';
import toast from 'react-hot-toast';

import {
  VenueCard,
  KnockoutCard,
  MatchEditModal,
  PlayedWarningDialog,
} from '@/features/final-day/components';
import {
  useFinalDayMatches,
  useGenerateFinalDaySchedule,
  useUpdateMatchTeams,
  useSwapTeams,
  useCheckPlayed,
  useUpdateFinalsBracket,
} from '@/features/final-day/hooks';
import type {
  FinalMatch,
  VenueSchedule,
} from '@/features/final-day/types';
import { useTeams } from '@/features/teams/hooks';
import { useVenuesByTournament, useUpdateVenue } from '@/features/venues/hooks';
import { useAppStore } from '@/stores/appStore';
import { supabase } from '@/lib/supabase';
import { withResultsOverwriteConfirm } from '@/lib/dbErrors';

// クリック入れ替え用の型
interface SwapSlot {
  matchId: number;
  side: 'home' | 'away';
  teamId?: number;
  displayName: string;
}

export default function FinalDaySchedule() {
  const { currentTournament } = useAppStore();
  const tournamentId = currentTournament?.id || 1;

  // 最終日の日付（大会終了日）
  const finalDayDate = currentTournament?.endDate || new Date().toISOString().split('T')[0];

  // データ取得
  const { data: allMatches, isLoading, refetch } = useFinalDayMatches(tournamentId, finalDayDate);
  const { data: teams = [] } = useTeams(tournamentId);
  const { data: venues = [] } = useVenuesByTournament(tournamentId);

  // ミューテーション
  const generateSchedule = useGenerateFinalDaySchedule(tournamentId);
  const updateMatchTeams = useUpdateMatchTeams(tournamentId);
  const swapTeams = useSwapTeams(tournamentId);
  const updateFinalsBracket = useUpdateFinalsBracket(tournamentId);
  const updateVenue = useUpdateVenue();

  // ローカルステート
  const [editingMatch, setEditingMatch] = useState<FinalMatch | null>(null);

  // クリック入れ替えモード用ステート
  const [selectedSlot, setSelectedSlot] = useState<SwapSlot | null>(null);

  // 対戦済み警告用ステート
  const [pendingSwap, setPendingSwap] = useState<{
    from: SwapSlot;
    to: SwapSlot;
    playedInfo: {
      team1Name: string;
      team2Name: string;
      matchDate?: string | null;
      score?: string | null;
    };
  } | null>(null);
  const checkPlayed = useCheckPlayed(tournamentId);

  // 連打防止用ref
  const swappingRef = useRef<Set<number>>(new Set());

  // 試合を会場別・種別別に分類
  const { trainingVenues, knockoutVenues } = useMemo(() => {
    if (!allMatches) {
      return { trainingVenues: [], knockoutVenues: [] };
    }

    // 研修試合（会場別）
    const trainingMap = new Map<number, VenueSchedule>();
    // 決勝トーナメント（会場別）
    const knockoutMap = new Map<number, { name: string; matches: FinalMatch[] }>();

    allMatches.forEach((match) => {
      if (match.matchType === 'training') {
        const venueId = match.venue.id;
        if (!trainingMap.has(venueId)) {
          // venues dataから会場担当情報を取得
          const venueData = venues.find(v => v.id === venueId);
          // managerTeamId または snake_case の manager_team_id を使用
          const managerId = venueData?.managerTeamId ?? venueData?.manager_team_id;
          const managerTeam = managerId
            ? teams.find(t => t.id === managerId)
            : null;
          // 混合会場フラグを取得
          const venueExt = venueData as { isMixedUse?: boolean; is_mixed_use?: boolean; finalsMatchCount?: number; finals_match_count?: number } | undefined;
          const isMixedUse = venueExt?.isMixedUse ?? venueExt?.is_mixed_use ?? false;
          const finalsMatchCount = venueExt?.finalsMatchCount ?? venueExt?.finals_match_count ?? 1;

          trainingMap.set(venueId, {
            id: venueId,
            name: match.venue.name,
            manager: managerTeam?.shortName || managerTeam?.name,
            matches: [],
            isMixedUse,
            finalsMatchCount,
          });
        }
        trainingMap.get(venueId)!.matches.push(match);
      } else {
        // 決勝トーナメント（semifinal, third_place, final）
        const venueId = match.venue.id;
        if (!knockoutMap.has(venueId)) {
          knockoutMap.set(venueId, {
            name: match.venue.name || '駒場スタジアム',
            matches: [],
          });
        }
        knockoutMap.get(venueId)!.matches.push(match);
      }
    });

    // 各会場の試合を時間順にソート
    trainingMap.forEach((venue) => {
      venue.matches.sort((a, b) => a.matchOrder - b.matchOrder);
    });
    knockoutMap.forEach((venue) => {
      venue.matches.sort((a, b) => a.matchOrder - b.matchOrder);
    });

    return {
      trainingVenues: Array.from(trainingMap.values()),
      knockoutVenues: Array.from(knockoutMap.entries()).map(([id, data]) => ({
        id,
        name: data.name,
        matches: data.matches,
      })),
    };
  }, [allMatches, venues, teams]);

  // チーム入れ替え実行
  const executeSwap = async (from: SwapSlot, to: SwapSlot) => {
    // 同じ試合に対する重複呼び出しを防止
    if (swappingRef.current.has(from.matchId)) {
      console.log('[SwapTeams] 重複呼び出しをスキップ:', from.matchId);
      return;
    }
    swappingRef.current.add(from.matchId);

    try {
      await swapTeams.mutateAsync({
        match1Id: from.matchId,
        side1: from.side,
        match2Id: to.matchId,
        side2: to.side,
      });
      toast.success('チームを入れ替えました');
    } catch (error) {
      console.error('Failed to swap teams:', error);
      toast.error('チームの入れ替えに失敗しました');
    } finally {
      // 少し遅延してから解除（連打防止）
      setTimeout(() => {
        swappingRef.current.delete(from.matchId);
      }, 500);
    }
  };

  // クリック入れ替えモード: チームスロットクリック時
  const handleSlotClick = async (matchId: number, side: 'home' | 'away') => {
    // クリックされたスロットの情報を取得
    const match = allMatches?.find(m => m.id === matchId);
    if (!match) return;

    const clickedTeam = side === 'home' ? match.homeTeam : match.awayTeam;
    const clickedSlot: SwapSlot = {
      matchId,
      side,
      teamId: clickedTeam.teamId,
      displayName: clickedTeam.displayName,
    };

    // 選択解除
    if (selectedSlot?.matchId === matchId && selectedSlot?.side === side) {
      setSelectedSlot(null);
      return;
    }

    // 既に選択中のスロットがある場合は入れ替え実行
    if (selectedSlot) {
      const team1Id = selectedSlot.teamId;
      const team2Id = clickedSlot.teamId;

      // 対戦済みチェック
      if (team1Id && team2Id) {
        try {
          const result = await checkPlayed.mutateAsync({ team1Id, team2Id });
          if (result.played) {
            const score = result.homeScore !== null && result.awayScore !== null
              ? `${result.homeScore}-${result.awayScore}`
              : null;
            setPendingSwap({
              from: selectedSlot,
              to: clickedSlot,
              playedInfo: {
                team1Name: selectedSlot.displayName,
                team2Name: clickedSlot.displayName,
                matchDate: result.matchDate,
                score,
              },
            });
            setSelectedSlot(null);
            return;
          }
        } catch (error) {
          console.error('Failed to check played:', error);
        }
      }

      // 入れ替え実行
      executeSwap(selectedSlot, clickedSlot);
      setSelectedSlot(null);
      return;
    }

    // 最初のクリック: 選択状態にする
    setSelectedSlot(clickedSlot);
  };

  // 警告ダイアログで強制確定
  const handleForceSwap = () => {
    if (pendingSwap) {
      executeSwap(pendingSwap.from, pendingSwap.to);
      setPendingSwap(null);
    }
  };

  // 警告ダイアログをキャンセル
  const handleCancelSwap = () => {
    setPendingSwap(null);
  };

  // 準決勝結果を3決・決勝に反映
  const handleUpdateBracket = async () => {
    try {
      await updateFinalsBracket.mutateAsync();
      toast.success('準決勝結果を反映しました');
      refetch();
    } catch (error) {
      console.error('Failed to update bracket:', error);
      toast.error('結果反映に失敗しました');
    }
  };

  // 生成方式選択ダイアログ
  const [showGenerateDialog, setShowGenerateDialog] = useState(false);

  // 自動生成
  const handleGenerate = async () => {
    // 予選リーグの未完了試合数をチェック
    const { data: prelimMatches } = await supabase
      .from('matches')
      .select('id, status')
      .eq('tournament_id', tournamentId)
      .eq('stage', 'preliminary');

    const incompleteCount = ((prelimMatches || []) as Array<{ status: string }>).filter(m => m.status !== 'completed').length;

    if (incompleteCount > 0) {
      if (!confirm(
        `⚠️ 未完了の予選試合が ${incompleteCount} 試合あります。\n` +
        `暫定順位で決勝トーナメントを作成しますか？\n\n` +
        `※ 既存の最終日試合は上書きされます。`
      )) {
        return;
      }
    }

    setShowGenerateDialog(true);
  };

  const executeGenerate = async (qualificationRule: 'group_based' | 'overall_ranking') => {
    setShowGenerateDialog(false);
    try {
      // 結果が入力済みの最終日の試合（準決勝など）があると DB が拒否する。
      // 件数を示して確認し、承諾されたときだけ上書きする（R-09）
      const created = await withResultsOverwriteConfirm(
        (force) => generateSchedule.mutateAsync({ qualificationRule, force }),
        '最終日（決勝トーナメント・研修試合）'
      );
      if (!created) {
        toast('生成を取りやめました（既存の日程と結果はそのままです）');
        return;
      }
      toast.success('組み合わせを生成しました');
      refetch();
    } catch (error) {
      console.error('Failed to generate schedule:', error);
      toast.error(error instanceof Error && error.message ? error.message : '生成に失敗しました');
    }
  };

  // 試合編集保存
  const handleSaveMatch = async (match: FinalMatch) => {
    if (!match.homeTeam.teamId || !match.awayTeam.teamId) return;

    try {
      await updateMatchTeams.mutateAsync({
        matchId: match.id,
        homeTeamId: match.homeTeam.teamId,
        awayTeamId: match.awayTeam.teamId,
      });
      toast.success('保存しました');
      setEditingMatch(null);
      refetch();
    } catch (error) {
      console.error('Failed to save match:', error);
      toast.error('保存に失敗しました');
    }
  };

  // 会場担当変更
  const handleManagerChange = async (venueId: number, teamId: number | null) => {
    try {
      await updateVenue.mutateAsync({
        id: venueId,
        managerTeamId: teamId,
      });
      toast.success('会場担当を変更しました');
    } catch (error) {
      console.error('Failed to update venue manager:', error);
      toast.error('会場担当の変更に失敗しました');
    }
  };

  // 日付フォーマット
  const formatDate = (dateStr: string) => {
    const date = new Date(dateStr);
    const days = ['日', '月', '火', '水', '木', '金', '土'];
    return `${date.getMonth() + 1}月${date.getDate()}日（${days[date.getDay()]}）`;
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
      </div>
    );
  }

  return (
    <div className="p-4 max-w-7xl mx-auto">
      {/* ヘッダー */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
        <div>
          <h1 className="text-xl font-bold flex items-center gap-2">
            <Calendar size={24} />
            最終日 組み合わせ
          </h1>
          <p className="text-gray-600 text-sm mt-1">
            {formatDate(finalDayDate)}【順位リーグ・決勝トーナメント】
          </p>
        </div>
        <div className="flex gap-2">
          <button
            onClick={handleGenerate}
            disabled={generateSchedule.isPending}
            className="flex items-center gap-2 px-4 py-2 border rounded hover:bg-gray-100 disabled:opacity-50"
          >
            <RefreshCw size={16} className={generateSchedule.isPending ? 'animate-spin' : ''} />
            自動生成
          </button>
          <button
            onClick={() => refetch()}
            className="flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700"
          >
            <Save size={16} />
            更新
          </button>
        </div>
      </div>

      {/* ヒント */}
      <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 mb-6 text-sm text-blue-800">
        {selectedSlot ? (
          <span className="font-medium text-blue-900">
            「{selectedSlot.displayName}」を選択中 - 入れ替え先のチームをクリックしてください（キャンセル: 同じチームを再クリック）
          </span>
        ) : (
          <>
            チームをクリックして選択後、別のチームをクリックで入れ替えできます。
            試合行をクリックすると詳細を編集できます。
          </>
        )}
      </div>

      {/* 順位リーグ（研修試合） */}
      <section className="mb-8">
        <h2 className="text-lg font-semibold mb-3 pb-2 border-b">
          【順位リーグ】
        </h2>
        {trainingVenues.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            {trainingVenues.map((venue) => (
              <VenueCard
                key={venue.id}
                venue={venue}
                teams={teams}
                onMatchClick={setEditingMatch}
                onManagerChange={handleManagerChange}
                selectedSlot={selectedSlot}
                onSlotClick={handleSlotClick}
              />
            ))}
          </div>
        ) : (
          <div className="bg-gray-50 rounded-lg p-8 text-center text-gray-500">
            研修試合がありません。「自動生成」ボタンで生成してください。
          </div>
        )}
      </section>

      {/* 決勝トーナメント */}
      <section>
        <h2 className="text-lg font-semibold mb-3 pb-2 border-b">
          【3決・決勝戦】
        </h2>
        {knockoutVenues.length > 0 ? (
          <div className="flex flex-wrap gap-4">
            {knockoutVenues.map((venue, idx) => (
              <div key={venue.id} className="w-full md:w-[calc(25%-0.75rem)]">
                <KnockoutCard
                  venueName={venue.name}
                  matches={venue.matches}
                  onMatchClick={setEditingMatch}
                  onUpdateBracket={idx === 0 ? handleUpdateBracket : undefined}
                  isUpdating={updateFinalsBracket.isPending}
                  selectedSlot={selectedSlot}
                  onSlotClick={handleSlotClick}
                />
              </div>
            ))}
          </div>
        ) : (
          <div className="bg-gray-50 rounded-lg p-8 text-center text-gray-500">
            決勝トーナメントがありません。「自動生成」ボタンで生成してください。
          </div>
        )}
      </section>

      {/* 編集モーダル */}
      {editingMatch && (
        <MatchEditModal
          match={editingMatch}
          teams={teams}
          onSave={handleSaveMatch}
          onClose={() => setEditingMatch(null)}
        />
      )}

      {/* 対戦済み警告ダイアログ */}
      <PlayedWarningDialog
        isOpen={!!pendingSwap}
        team1Name={pendingSwap?.playedInfo.team1Name || ''}
        team2Name={pendingSwap?.playedInfo.team2Name || ''}
        matchDate={pendingSwap?.playedInfo.matchDate}
        score={pendingSwap?.playedInfo.score}
        onConfirm={handleForceSwap}
        onCancel={handleCancelSwap}
      />

      {/* 生成方式選択ダイアログ */}
      {showGenerateDialog && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg shadow-xl p-6 max-w-md w-full mx-4">
            <h3 className="text-lg font-bold mb-2">決勝進出チームの決定方法</h3>
            <p className="text-sm text-gray-600 mb-4">
              決勝トーナメントに進出する4チームの決め方を選択してください。
              既存の最終日試合は上書きされます。
            </p>
            <div className="space-y-3">
              <button
                onClick={() => executeGenerate('group_based')}
                disabled={generateSchedule.isPending}
                className="w-full text-left p-4 border-2 rounded-lg hover:border-blue-500 hover:bg-blue-50 transition-colors"
              >
                <div className="font-bold text-blue-700">各グループ1位</div>
                <div className="text-sm text-gray-600 mt-1">
                  A, B, C, D... 各グループの1位チームが決勝T進出
                </div>
              </button>
              <button
                onClick={() => executeGenerate('overall_ranking')}
                disabled={generateSchedule.isPending}
                className="w-full text-left p-4 border-2 rounded-lg hover:border-green-500 hover:bg-green-50 transition-colors"
              >
                <div className="font-bold text-green-700">総合順位 上位4チーム</div>
                <div className="text-sm text-gray-600 mt-1">
                  全チームの総合順位（勝点→得失点差→得点）で上位4チームが決勝T進出
                </div>
              </button>
            </div>
            <button
              onClick={() => setShowGenerateDialog(false)}
              className="w-full mt-4 py-2 text-sm text-gray-500 hover:text-gray-700"
            >
              キャンセル
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

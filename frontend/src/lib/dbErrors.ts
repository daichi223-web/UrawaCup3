/**
 * DB 関数（supabase/schema.sql の共有ブロック S5）が返すエラーの扱い
 *
 * 関数側の SQLSTATE:
 *   UC001 … 置換しようとした日程に、結果が入力済みの試合がある（DETAIL に件数）
 *   UC002 … 他の端末が先にその試合を更新していた
 *   42501 … 権限なし
 */

export interface DbErrorLike {
  code?: string
  message?: string
  details?: string | null
  hint?: string | null
}

/** 置換対象に、結果が入力済みの試合が含まれている。count はその件数 */
export class ResultsExistError extends Error {
  readonly count: number
  constructor(message: string, count: number) {
    super(message)
    this.name = 'ResultsExistError'
    this.count = count
  }
}

/** 他の端末が先に更新していた（画面を読み込み直してから入力し直す） */
export class StaleMatchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StaleMatchError'
  }
}

/** Supabase のエラーを、画面で扱いやすい例外に変える */
export function toAppError(error: DbErrorLike, fallback = '処理に失敗しました'): Error {
  const message = error.message || fallback
  if (error.code === 'UC001') {
    const count = Number.parseInt(error.details ?? '', 10)
    return new ResultsExistError(message, Number.isFinite(count) ? count : 0)
  }
  if (error.code === 'UC002') return new StaleMatchError(message)
  if (error.code === '42501') return new Error(message.includes('権限') || message.includes('だけ') ? message : 'この操作を行う権限がありません')
  return new Error(message)
}

/**
 * 「結果が入力済みの試合を消してよいか」を確認してから、上書き指定つきでやり直す。
 *
 * run(false) を実行し、DB が「結果入力済みの試合がある」と拒否したら（何も変更されていない）、
 * 件数を示して確認を取り、承諾されたときだけ run(true) を実行する。
 * 断られたら null を返す。
 */
export async function withResultsOverwriteConfirm<T>(
  run: (force: boolean) => Promise<T>,
  what: string,
  confirmFn: (message: string) => boolean = (m) => window.confirm(m)
): Promise<T | null> {
  try {
    return await run(false)
  } catch (e) {
    if (!(e instanceof ResultsExistError)) throw e
    const ok = confirmFn(
      `${what}には、結果が入力済みの試合が ${e.count} 件あります。\n` +
        '作り直すと、その試合の結果と得点者はすべて削除され、元に戻せません。\n\n' +
        '削除して作り直しますか？'
    )
    if (!ok) return null
    return await run(true)
  }
}

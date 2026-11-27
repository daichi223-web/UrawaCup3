// DB 関数のエラーの扱いと、「結果入力済みの試合を消してよいか」の確認の流れ [R-09]
import { describe, expect, it, vi } from 'vitest'
import { ResultsExistError, StaleMatchError, toAppError, withResultsOverwriteConfirm } from './dbErrors'

describe('toAppError', () => {
  it('UC001 → ResultsExistError（DETAIL の件数つき）', () => {
    const e = toAppError({ code: 'UC001', message: '結果が入力済みの予選試合が 12 件あります', details: '12' })
    expect(e).toBeInstanceOf(ResultsExistError)
    expect((e as ResultsExistError).count).toBe(12)
  })

  it('UC002 → StaleMatchError', () => {
    expect(toAppError({ code: 'UC002', message: '他の端末でこの試合が更新されています' })).toBeInstanceOf(StaleMatchError)
  })

  it('それ以外は DB のメッセージをそのまま持つ Error。メッセージが無ければ既定文', () => {
    expect(toAppError({ code: '22023', message: 'PK戦のスコアが同数です' }).message).toBe('PK戦のスコアが同数です')
    expect(toAppError({}, '保存に失敗しました').message).toBe('保存に失敗しました')
  })
})

describe('withResultsOverwriteConfirm', () => {
  it('結果入力済みの試合が無ければ、確認せずに 1 回だけ実行する（上書き指定なし）', async () => {
    const run = vi.fn(async (force: boolean) => ({ force }))
    const confirm = vi.fn(() => true)
    expect(await withResultsOverwriteConfirm(run, '予選リーグ', confirm)).toEqual({ force: false })
    expect(run).toHaveBeenCalledTimes(1)
    expect(confirm).not.toHaveBeenCalled()
  })

  it('DB が拒否したら件数を示して確認し、承諾されたときだけ上書き指定で呼び直す', async () => {
    const run = vi.fn(async (force: boolean) => {
      if (!force) throw new ResultsExistError('結果が入力済みの予選試合が 12 件あります', 12)
      return 'done'
    })
    const confirm = vi.fn((_message: string) => true)
    expect(await withResultsOverwriteConfirm(run, '予選リーグ', confirm)).toBe('done')
    expect(run.mock.calls.map((c) => c[0])).toEqual([false, true])
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm.mock.calls[0][0]).toContain('予選リーグ')
    expect(confirm.mock.calls[0][0]).toContain('12 件')
  })

  it('確認で断られたら、上書きせずに null を返す（日程も結果もそのまま）', async () => {
    const run = vi.fn(async (force: boolean) => {
      if (!force) throw new ResultsExistError('x', 3)
      return 'done'
    })
    expect(await withResultsOverwriteConfirm(run, '研修試合', () => false)).toBeNull()
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('それ以外のエラー（権限なし・通信失敗など）は確認せずにそのまま投げる', async () => {
    const confirm = vi.fn(() => true)
    await expect(
      withResultsOverwriteConfirm(async () => { throw new Error('日程の置換は管理者だけが実行できます') }, '予選リーグ', confirm)
    ).rejects.toThrow('管理者だけ')
    expect(confirm).not.toHaveBeenCalled()
  })
})

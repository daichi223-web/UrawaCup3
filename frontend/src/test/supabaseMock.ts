/**
 * 単体テスト用の Supabase クライアントの代用品。
 *
 * - `from(table).select()...` や `rpc(name, args)` の呼び出しを記録する
 * - 応答は `respond()` で登録した関数が決める（未登録なら空の成功）
 *
 * 使い方:
 *   const mock = vi.hoisted(() => ({ current: null as unknown as SupabaseMock }))
 *   vi.mock('@/lib/supabase', async () => {
 *     const { createSupabaseMock } = await import('@/test/supabaseMock')
 *     mock.current = createSupabaseMock()
 *     return { supabase: mock.current.client, isSupabaseConfigured: true }
 *   })
 */

export interface RecordedOp {
  method: string
  args: unknown[]
}

export interface RecordedCall {
  kind: 'from' | 'rpc'
  /** from() のテーブル名 */
  table?: string
  /** rpc() の関数名と引数 */
  name?: string
  args?: Record<string, unknown>
  /** from() に続けて呼ばれたメソッド（select / eq / delete / insert …）を順に */
  ops: RecordedOp[]
}

export interface MockResponse {
  data?: unknown
  error?: { code?: string; message: string; details?: string; hint?: string } | null
  count?: number | null
}

type Responder = (call: RecordedCall) => MockResponse | undefined

export interface SupabaseMock {
  client: Record<string, unknown>
  calls: RecordedCall[]
  /** 応答を決める関数を登録する（後から登録したものが優先。undefined を返すと次へ） */
  respond(responder: Responder): void
  reset(): void
  /** そのテーブルに対して、指定のメソッド（例: 'delete'）を含む呼び出し */
  tableCalls(table: string, method?: string): RecordedCall[]
  rpcCalls(name?: string): RecordedCall[]
}

export const hasOp = (call: RecordedCall, method: string) => call.ops.some((o) => o.method === method)

export function createSupabaseMock(): SupabaseMock {
  const calls: RecordedCall[] = []
  let responders: Responder[] = []

  const resolve = (call: RecordedCall): Required<MockResponse> => {
    for (const r of [...responders].reverse()) {
      const res = r(call)
      if (res) return { data: null, error: null, count: null, ...res }
    }
    const single = hasOp(call, 'single') || hasOp(call, 'maybeSingle')
    return { data: call.kind === 'rpc' || single ? null : [], error: null, count: null }
  }

  const thenable = (call: RecordedCall): unknown => {
    const proxy: unknown = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (onOk: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) =>
              Promise.resolve(resolve(call)).then(onOk, onErr)
          }
          return (...args: unknown[]) => {
            call.ops.push({ method: String(prop), args })
            return proxy
          }
        },
      }
    )
    return proxy
  }

  const client = {
    from(table: string) {
      const call: RecordedCall = { kind: 'from', table, ops: [] }
      calls.push(call)
      return thenable(call)
    },
    rpc(name: string, args?: Record<string, unknown>) {
      const call: RecordedCall = { kind: 'rpc', name, args: args ?? {}, ops: [] }
      calls.push(call)
      return thenable(call)
    },
    auth: {
      getSession: async () => ({ data: { session: { user: { id: 'user-1' }, access_token: 't' } }, error: null }),
      getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      signOut: async () => ({ error: null }),
    },
    channel: () => {
      const ch = { on: () => ch, subscribe: () => ch, unsubscribe() {} }
      return ch
    },
    removeChannel() {},
  }

  return {
    client,
    calls,
    respond(responder) {
      responders.push(responder)
    },
    reset() {
      calls.length = 0
      responders = []
    },
    tableCalls(table, method) {
      return calls.filter((c) => c.kind === 'from' && c.table === table && (!method || hasOp(c, method)))
    },
    rpcCalls(name) {
      return calls.filter((c) => c.kind === 'rpc' && (!name || c.name === name))
    },
  }
}

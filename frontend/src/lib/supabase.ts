import { createClient, SupabaseClient } from '@supabase/supabase-js'
import type { Database } from './database.types'

// ============================================
// タイムアウト付きPromise実行ユーティリティ
// ============================================

/**
 * Promiseにタイムアウトを追加する
 * @param promise 実行するPromise
 * @param timeoutMs タイムアウト時間（ミリ秒）
 * @param errorMessage タイムアウト時のエラーメッセージ
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number = 15000,
  errorMessage: string = 'リクエストがタイムアウトしました'
): Promise<T> {
  const timeoutPromise = new Promise<never>((_, reject) => {
    setTimeout(() => {
      reject(new Error(errorMessage))
    }, timeoutMs)
  })

  return Promise.race([promise, timeoutPromise])
}

// 接続先は環境変数からだけ受け取る。
// 以前はここに特定プロジェクトの URL と anon key を「開発用フォールバック」として直書きしていた。
// 環境変数を設定せずに開発サーバーを起動すると、そのプロジェクトの実データを読み書きしてしまうので削除した
// （docs/review-2026-11-26.md R-29。鍵は Git の履歴に残っているので、ローテーションはプロジェクト側で行うこと）。
// 未設定のときは isSupabaseConfigured が false になり、App.tsx が「設定が必要です」画面を出す。
const envSupabaseUrl = import.meta.env.VITE_SUPABASE_URL
const envSupabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!envSupabaseUrl || !envSupabaseAnonKey) {
  if (import.meta.env.PROD) {
    throw new Error(
      'Supabase environment variables are required in production. ' +
      'Please set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in your environment.'
    )
  }
  console.warn(
    '%c[Supabase] VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY が未設定です。' +
    'frontend/.env.local などに設定してください（.env.example を参照）。',
    'background: #ff9800; color: #000; padding: 4px; border-radius: 4px;'
  )
}

const supabaseUrl: string = envSupabaseUrl || ''
const supabaseAnonKey: string = envSupabaseAnonKey || ''

// Debugging: Expose URL and log configuration source
if (typeof window !== 'undefined') {
  // @ts-expect-error Expose debug info on window object
  window.__SUPABASE_URL__ = supabaseUrl

  const isUsingEnvVars = !!envSupabaseUrl && !!envSupabaseAnonKey
  console.log(
    `%c[Supabase] ${isUsingEnvVars ? 'Initialized with environment variables' : 'Not configured (environment variables missing)'}`,
    `background: #333; color: ${isUsingEnvVars ? '#00d1b2' : '#ff9800'}; padding: 4px; border-radius: 4px;`
  )
}

export const isSupabaseConfigured = !!supabaseUrl && !!supabaseAnonKey

// 開発環境または設定不備時にクラッシュしないようにする
const createSafeClient = () => {
  if (isSupabaseConfigured) {
    return createClient<Database>(supabaseUrl, supabaseAnonKey)
  }

  console.warn('Supabase env vars missing. Using dummy client.')

  // ダミークライアント（API呼び出しでエラーを返す）
  return new Proxy({} as SupabaseClient<Database>, {
    get: (_target, prop) => {
      // 認証関連のモック（AuthStoreの初期化で落ちないように）
      if (prop === 'auth') {
        return {
          onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => { } } } }),
          getSession: async () => ({ data: { session: null }, error: null }),
          signInWithPassword: async () => ({ data: { user: null, session: null }, error: new Error('Supabase not configured') }),
          signOut: async () => ({ error: null }),
        }
      }

      // channel（realtime）のモック
      if (prop === 'channel') {
        return () => ({
          on: () => ({ subscribe: () => { } }),
          subscribe: () => { },
          unsubscribe: () => { }
        })
      }

      // その他のメソッド呼び出し
      return () => {
        console.error(`Supabase not configured: Calling ${String(prop)}`)
        throw new Error('Supabase environment variables are missing. Please check your Vercel settings.')
      }
    }
  })
}

export const supabase = createSafeClient()

// 認証ヘルパー
export const auth = supabase.auth

// リアルタイムサブスクリプション用
export const realtime = supabase.channel('public')

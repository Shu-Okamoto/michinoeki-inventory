import { NextRequest, NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { kvGet, kvSet } from '@/lib/db'
import { ORG, hasOperationalAccess, resolveRoleByEmail } from '@/lib/users'
import { authOptions } from '@/lib/auth'
import { listMailImports, getMailImport, correctMailImport, deleteFailedImports } from '@/lib/mailimport'
import { runGmailImport, tokenScopes, listGmailLabels, type GmailSettings } from '@/lib/gmailimport'
import { initTxTables } from '@/lib/transactions'

// メール自動取込の設定・履歴・誤読修正。
// 取込そのものは /api/cron/import-sales が行う（ここは管理画面向け）。

// リフレッシュトークンは秘密情報なので画面には返さない
function publicSettings(s: GmailSettings) {
  const { refreshToken, ...rest } = s || {}
  return { ...rest, hasRefreshToken: !!refreshToken }
}

async function guard() {
  const session = await getServerSession(authOptions)
  const email = session?.user?.email
  if (!email) return { error: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const { role } = await resolveRoleByEmail(email)
  if (!hasOperationalAccess(role)) {
    return { error: NextResponse.json({ error: '権限がありません' }, { status: 403 }) }
  }
  return { session, role }
}

export async function GET() {
  const g = await guard()
  if (g.error) return g.error
  await initTxTables()
  const settings: GmailSettings = (await kvGet(ORG, 'gmail_settings')) || {}
  const imports = await listMailImports(ORG, 100)
  return NextResponse.json({
    settings: publicSettings(settings),
    imports,
    hasApiKey: !!process.env.ANTHROPIC_API_KEY,
  })
}

export async function POST(req: NextRequest) {
  const g = await guard()
  if (g.error) return g.error
  await initTxTables()

  const body = await req.json()
  const action = body.action as string
  const cur: GmailSettings = (await kvGet(ORG, 'gmail_settings')) || {}
  const who = g.session?.user?.email || ''

  if (action === 'save_settings') {
    const next: GmailSettings = {
      ...cur,
      labelId: body.labelId ?? cur.labelId,
      labelName: body.labelName ?? cur.labelName,
      defaultSeller: body.defaultSeller ?? cur.defaultSeller,
      sellerByEmail: body.sellerByEmail ?? cur.sellerByEmail,
      ignoreSenders: body.ignoreSenders ?? cur.ignoreSenders,
      days: body.days ?? cur.days,
      updatedAt: new Date().toISOString(),
      updatedBy: who,
    }
    await kvSet(ORG, 'gmail_settings', next)
    return NextResponse.json({ ok: true, settings: publicSettings(next) })
  }

  // 自動取り込みを有効にする。cronにはログインセッションが無いため、
  // いまログインしているGoogleアカウントのリフレッシュトークンを保存して使う。
  if (action === 'enable') {
    const token = (g.session as any)?.refreshToken
    if (!token && !cur.refreshToken) {
      return NextResponse.json({
        error: 'Googleのリフレッシュトークンが取得できませんでした。いったんログアウトし、Googleアカウントで再度ログインし直してから有効にしてください。',
      }, { status: 400 })
    }
    // 保存する前に、そのトークンにGmailの権限が付いているか確かめる。
    // ログインセッションはCookieに残り続けるため、Gmailの権限を追加する前の
    // 古いログインのままだと権限なしのトークンを保存してしまう。
    const use = token || cur.refreshToken
    const scopes = await tokenScopes(use)
    if (scopes && !scopes.some(s => /gmail\.(readonly|modify)$/.test(s))) {
      return NextResponse.json({
        error: 'いまのログインにはGmailの権限が付いていません（取得できた権限: '
          + scopes.join(', ')
          + '）。いったんログアウトし、Googleアカウントでログインし直して、同意画面で Gmail の確認項目すべてにチェックを入れてから、もう一度「有効にする」を押してください。',
        scopes,
      }, { status: 400 })
    }

    const next: GmailSettings = {
      ...cur, autoImport: true,
      refreshToken: use,
      updatedAt: new Date().toISOString(), updatedBy: who,
    }
    await kvSet(ORG, 'gmail_settings', next)
    return NextResponse.json({ ok: true, settings: publicSettings(next), scopes: scopes || undefined })
  }

  if (action === 'disable') {
    const next: GmailSettings = { ...cur, autoImport: false, updatedAt: new Date().toISOString(), updatedBy: who }
    await kvSet(ORG, 'gmail_settings', next)
    return NextResponse.json({ ok: true, settings: publicSettings(next) })
  }

  // 保存済みのリフレッシュトークンを消す（連携の解除）
  if (action === 'revoke') {
    const next: GmailSettings = { ...cur, autoImport: false, refreshToken: undefined, updatedAt: new Date().toISOString(), updatedBy: who }
    await kvSet(ORG, 'gmail_settings', next)
    return NextResponse.json({ ok: true, settings: publicSettings(next) })
  }

  // 誤読の修正。反映済みの数量を取り消して、直した数量で入れ直す。
  if (action === 'correct') {
    const messageId = String(body.messageId || '')
    if (!messageId) return NextResponse.json({ error: 'messageId が必要です' }, { status: 400 })
    const items = Array.isArray(body.items) ? body.items : []
    try {
      const rec = await correctMailImport(ORG, messageId, items, body.date || undefined)
      return NextResponse.json({ ok: true, record: rec })
    } catch (e: any) {
      return NextResponse.json({ error: e?.message || '修正に失敗しました' }, { status: 400 })
    }
  }

  // 「今すぐ取り込む」。Hobbyプランのcronは1日1回しか回せないため、
  // 必要なときに画面から取り込めるようにしている。
  if (action === 'run') {
    try {
      const r = await runGmailImport({ ignoreDisabled: true })
      if (r.ran) await kvSet(ORG, 'gmail_settings', { ...cur, lastRunAt: new Date().toISOString() })
      const settings: GmailSettings = (await kvGet(ORG, 'gmail_settings')) || {}
      return NextResponse.json({ ok: true, run: r, settings: publicSettings(settings) })
    } catch (e: any) {
      return NextResponse.json({ error: e?.message || '取り込みに失敗しました' }, { status: 500 })
    }
  }

  // Gmailのラベル（フォルダ）一覧。画面で選べるようにするため。
  if (action === 'labels') {
    try {
      return NextResponse.json({ ok: true, labels: await listGmailLabels() })
    } catch (e: any) {
      return NextResponse.json({ error: e?.message || 'ラベル一覧を取得できませんでした' }, { status: 400 })
    }
  }

  // 「以後、未登録一覧に出さない」送信元の登録・解除
  if (action === 'ignore_sender') {
    const addr = String(body.addr || '').trim().toLowerCase()
    if (!addr) return NextResponse.json({ error: 'アドレスが必要です' }, { status: 400 })
    const list = new Set(cur.ignoreSenders || [])
    if (body.undo) list.delete(addr); else list.add(addr)
    const next: GmailSettings = { ...cur, ignoreSenders: Array.from(list), updatedAt: new Date().toISOString(), updatedBy: who }
    await kvSet(ORG, 'gmail_settings', next)
    return NextResponse.json({ ok: true, settings: publicSettings(next) })
  }

  // 失敗した記録の掃除（販売数を反映していないので数量に影響しない）
  if (action === 'delete_failed') {
    const n = await deleteFailedImports(ORG, body.messageId ? String(body.messageId) : undefined)
    return NextResponse.json({ ok: true, deleted: n })
  }

  if (action === 'get') {
    const rec = await getMailImport(ORG, String(body.messageId || ''))
    if (!rec) return NextResponse.json({ error: '取込記録が見つかりません' }, { status: 404 })
    return NextResponse.json({ ok: true, record: rec })
  }

  return NextResponse.json({ error: '不明な操作です' }, { status: 400 })
}

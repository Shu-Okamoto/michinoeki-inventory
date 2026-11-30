import { NextRequest, NextResponse } from 'next/server'
import { google } from 'googleapis'
import { kvGet } from '@/lib/db'
import { ORG } from '@/lib/users'
import { importMail } from '@/lib/mailimport'

// メールからの売上（販売数）自動取り込み。Vercel Cron から定期実行される。
//
// cronにはログインセッションがないため、Gmailへのアクセスは
// 設定画面で保存したリフレッシュトークンを使って行う
// （設定 → Gmail連携 の「自動取り込みを有効にする」で保存される）。
export const dynamic = 'force-dynamic'
export const maxDuration = 60

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return true
  const auth = req.headers.get('authorization')
  const key = new URL(req.url).searchParams.get('key')
  return auth === `Bearer ${secret}` || key === secret
}

function decodeBody(raw: string): string {
  return Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8')
}
function extractBody(payload: any): string {
  if (!payload) return ''
  if (payload.body?.data) return decodeBody(payload.body.data)
  if (payload.parts) {
    for (const p of payload.parts) if (p.mimeType === 'text/plain' && p.body?.data) return decodeBody(p.body.data)
    for (const p of payload.parts) { const n = extractBody(p); if (n) return n }
  }
  return ''
}

// 本文から商品と数量を読み取る。商品マスタの名称に寄せて解釈させる。
async function parseWithClaude(body: string, products: string[]): Promise<Array<{ product: string; qty: number }>> {
  const apiKey = process.env.ANTHROPIC_API_KEY
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY が未設定です')
  const { default: Anthropic } = await import('@anthropic-ai/sdk')
  const anthropic = new Anthropic({ apiKey })
  const list = products.length ? products.join('、') : '（商品マスタ未登録）'
  const msg = await anthropic.messages.create({
    model: 'claude-sonnet-5',
    max_tokens: 2000,
    messages: [{
      role: 'user',
      content: '以下のメール本文から、売れた商品と販売数を抽出してください。\n'
        + '商品名は【商品マスタ】の表記に合わせてください。マスタに無い商品は含めないでください。\n'
        + '在庫数や入荷数が書かれている場合は含めないでください（販売数のみ）。\n'
        + `【商品マスタ】${list}\n【メール本文】\n${body}\n`
        + 'JSON配列のみ返答: [{"product":"商品名","qty":数量}]。該当がなければ []。',
    }],
  })
  const text = msg.content[0].type === 'text' ? msg.content[0].text : '[]'
  const parsed = JSON.parse(text.replace(/```json|```/g, '').trim())
  if (!Array.isArray(parsed)) return []
  return parsed
    .filter((x: any) => x && typeof x.product === 'string' && Number(x.qty) > 0)
    .map((x: any) => ({ product: String(x.product), qty: Number(x.qty) }))
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const gs: any = await kvGet(ORG, 'gmail_settings') || {}
  if (!gs.autoImport) {
    return NextResponse.json({ ok: true, ran: false, reason: '自動取り込みが無効です（設定で有効にしてください）' })
  }
  if (!gs.refreshToken) {
    return NextResponse.json({ ok: true, ran: false, reason: 'Gmailのリフレッシュトークンが未保存です（設定で有効化し直してください）' })
  }

  // 送信元メールアドレス → 販売先（店舗）の対応
  const map: Record<string, string> = gs.sellerByEmail || {}
  const resolveSeller = (fromAddr: string): string => {
    const m = fromAddr.match(/<([^>]+)>/)
    const addr = (m ? m[1] : fromAddr).trim().toLowerCase()
    if (map[addr]) return map[addr]
    const domain = addr.split('@')[1] || ''
    return map['@' + domain] || gs.defaultSeller || ''
  }

  try {
    const auth = new google.auth.OAuth2(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET)
    auth.setCredentials({ refresh_token: gs.refreshToken })
    const gmail = google.gmail({ version: 'v1', auth })

    const labelIds = [gs.labelId || 'INBOX', 'UNREAD']
    const list = await gmail.users.messages.list({ userId: 'me', labelIds, maxResults: 20 })
    const messages = list.data.messages || []

    const results: any[] = []
    let imported = 0, skipped = 0, failed = 0
    for (const m of messages) {
      if (!m.id) continue
      const detail = await gmail.users.messages.get({ userId: 'me', id: m.id })
      const headers = detail.data.payload?.headers || []
      const subject = headers.find(h => h.name === 'Subject')?.value || '（件名なし）'
      const fromAddr = headers.find(h => h.name === 'From')?.value || ''
      const body = extractBody(detail.data.payload)
      // メールの受信日を売上日に使う（取得できなければ当日）
      const ts = Number(detail.data.internalDate)
      const date = Number.isFinite(ts) && ts > 0
        ? new Date(ts + 9 * 3600 * 1000).toISOString().slice(0, 10)   // JST
        : new Date().toISOString().slice(0, 10)

      const r = await importMail(
        ORG, { messageId: m.id, subject, fromAddr, body },
        parseWithClaude, (f) => resolveSeller(f), date,
      )
      if (r.skipped) { skipped++; continue }
      if (r.record?.status === 'failed') failed++; else imported++
      results.push({ messageId: m.id, subject, seller: r.record?.seller, status: r.record?.status, error: r.record?.error })

      // 取り込めたメールは既読にして次回の対象から外す。
      // 失敗したメールは未読のまま残し、設定を直したあと再試行できるようにする。
      if (r.record?.status !== 'failed') {
        await gmail.users.messages.modify({ userId: 'me', id: m.id, requestBody: { removeLabelIds: ['UNREAD'] } })
      }
    }
    return NextResponse.json({ ok: true, ran: true, summary: { imported, skipped, failed }, results })
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || '取り込みに失敗しました' }, { status: 500 })
  }
}

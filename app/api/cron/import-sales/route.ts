import { NextRequest, NextResponse } from 'next/server'
import { kvGet, kvSet } from '@/lib/db'
import { ORG } from '@/lib/users'
import { runGmailImport, type GmailSettings } from '@/lib/gmailimport'

// メールからの売上（販売数）自動取込。Vercel Cron から1日1回実行される。
// （Hobbyプランのcronは日次までのため。もっと細かく回したいときは画面の
//   「今すぐ取り込む」を押すか、外部のスケジューラからこのURLを叩いてください。）
export const dynamic = 'force-dynamic'
export const maxDuration = 60

function authorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return true
  const auth = req.headers.get('authorization')
  const key = new URL(req.url).searchParams.get('key')
  return auth === `Bearer ${secret}` || key === secret
}

export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  try {
    const r = await runGmailImport()
    if (r.ran) {
      const gs: GmailSettings = (await kvGet(ORG, 'gmail_settings')) || {}
      await kvSet(ORG, 'gmail_settings', { ...gs, lastRunAt: new Date().toISOString() })
    }
    return NextResponse.json({ ok: true, ...r })
  } catch (e: any) {
    return NextResponse.json({ ok: false, error: e?.message || '取り込みに失敗しました' }, { status: 500 })
  }
}

'use client'

import { useEffect, useRef, useState } from 'react'
import { useSession } from 'next-auth/react'
import AppShell, { roleToView, type View } from '@/components/AppShell'

// ポータルのトップページ。
// 各システムのトップ画面をインラインフレームでそのまま並べて見せる。
// タイルの中はそのまま操作できるが、ページを眺めている間の誤操作を防ぐため、
// 「操作する」を押したタイルだけを操作可能にしている。
// 別タブで開くこともできる。

interface Tile {
  key: string
  title: string
  icon: string
  desc: string
  href: string           // 遷移先（別タブ・拡大で使う）
  src?: string           // 枠に表示するURL（未指定なら href + ?embed=1）
  external?: boolean     // 別オリジンのシステム（枠内に出ないことがある）
  wide?: boolean         // 横2列分を使う
}

const T: Record<string, Tile> = {
  news: {
    key: 'news', title: 'お知らせ', icon: '📢', href: '/news', wide: true,
    desc: '組合からの連絡事項です。',
  },
  deals: {
    key: 'deals', title: '取引（産直・卸売）', icon: '🤝', href: '/deals',
    desc: '出荷の登録から組合確認・成立までの取引ワークフローです。',
  },
  settlement: {
    key: 'settlement', title: '月末締め・請求書', icon: '🧮', href: '/settlement',
    desc: '月末締めと請求書の発行、生産者への振込管理です。',
  },
  analysis: {
    key: 'analysis', title: '出荷分析', icon: '📊', href: '/shipment-analysis',
    desc: '期間・生産者・商品ごとの出荷数と金額を集計します。',
  },
  mailImport: {
    key: 'mailImport', title: 'メール取込', icon: '📧', href: '/mail-import',
    desc: '店舗から届く販売数メールの自動取込と、読み取りの修正です。',
  },
  myInvoices: {
    key: 'myInvoices', title: '自分の請求書', icon: '🧾', href: '/my-invoices',
    desc: '自分に発行された請求書の確認・印刷です。',
  },
  tools: {
    key: 'tools', title: '在庫管理ツール', icon: '📦', href: '/tools',
    desc: '納品入力・売上入力・在庫状況・履歴。組合員ごとの閉じた在庫管理です。',
  },
  kyohai: {
    key: 'kyohai', title: '共配システム', icon: '🚚', href: '/kyohai', external: true,
    desc: '共同配送の便・スケジュール管理システムです。',
  },
  master: {
    key: 'master', title: '商品・道の駅 登録', icon: '🌱', href: '/master',
    desc: '自分の商品と納品先（道の駅）の登録です。',
  },
  producers: {
    key: 'producers', title: 'ユーザーマスタ', icon: '👤', href: '/producers',
    desc: '組合員の登録と、産直委託の掛け率の設定です。',
  },
  settings: {
    key: 'settings', title: '設定', icon: '⚙️', href: '/settings',
    desc: 'ポータル全体の設定です。',
  },
}

function tilesForView(view: View): Tile[] {
  if (view === 'admin') return [T.news, T.deals, T.settlement, T.analysis, T.mailImport, T.tools, T.kyohai, T.producers, T.settings]
  if (view === 'partner') return [T.news, T.deals, T.analysis, T.mailImport, T.tools, T.kyohai, T.master]
  if (view === 'seller') return [T.news, T.deals, T.analysis, T.myInvoices, T.tools, T.kyohai, T.master]
  if (view === 'producer') return [T.news, T.deals, T.myInvoices, T.tools, T.master]
  return []
}

// 枠の中は縮小して表示する。縮小した分だけ枠を広く取り、
// 小さな文字でも「トップ画面の様子」が分かるようにする。
const SCALE = 0.62

function Preview({ tile, onExpand }: { tile: Tile; onExpand: () => void }) {
  const [live, setLive] = useState(false)      // 操作可能にしたか
  const [loaded, setLoaded] = useState(false)
  const [slow, setSlow] = useState(false)
  const ref = useRef<HTMLIFrameElement | null>(null)
  const src = tile.src || `${tile.href}${tile.href.includes('?') ? '&' : '?'}embed=1`

  // 別オリジンのシステムは枠内の表示を拒む設定のことがあり、
  // 読み込めたかを中から確かめられない。一定時間で案内を出す。
  useEffect(() => {
    const t = setTimeout(() => { if (!loaded) setSlow(true) }, 6000)
    return () => clearTimeout(t)
  }, [loaded])

  const frameH = live ? 520 : 460

  return (
    <div style={{
      background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 12,
      overflow: 'hidden', display: 'flex', flexDirection: 'column',
      gridColumn: tile.wide ? 'span 2' : undefined,
    }}>
      {/* タイルの見出し */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', borderBottom: '1px solid var(--border)' }}>
        <span style={{ fontSize: 20 }}>{tile.icon}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 700 }}>{tile.title}</div>
          <div style={{ fontSize: 11, color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {tile.desc}
          </div>
        </div>
        <button onClick={onExpand} style={miniBtn} title="このシステムを大きく表示">⤢ 拡大</button>
        <a href={tile.href} target="_blank" rel="noopener noreferrer" style={{ ...miniBtn, textDecoration: 'none' }} title="別のタブで開く">
          ↗ 別タブ
        </a>
      </div>

      {/* 中身 */}
      <div style={{ position: 'relative', height: frameH, background: 'var(--bg)' }}>
        <iframe
          ref={ref}
          src={src}
          title={tile.title}
          onLoad={() => setLoaded(true)}
          style={{
            border: 'none',
            // 縮小表示のときは、縮小率の逆数だけ広げて描画する
            width: live ? '100%' : `${100 / SCALE}%`,
            height: live ? '100%' : `${100 / SCALE}%`,
            transform: live ? 'none' : `scale(${SCALE})`,
            transformOrigin: 'top left',
            pointerEvents: live ? 'auto' : 'none',
            display: 'block',
          }}
        />

        {/* 眺めている間の誤操作を防ぐ覆い。押すと操作できるようになる */}
        {!live && (
          <button
            onClick={() => setLive(true)}
            style={{
              position: 'absolute', inset: 0, border: 'none', cursor: 'pointer',
              background: 'transparent', display: 'flex', alignItems: 'flex-end',
              justifyContent: 'center', padding: 14,
            }}
            aria-label={`${tile.title}を操作する`}
          >
            <span style={{
              background: 'rgba(17,19,24,.82)', color: '#fff', borderRadius: 999,
              padding: '7px 16px', fontSize: 12, fontWeight: 700, backdropFilter: 'blur(2px)',
            }}>
              ここをクリックして操作する
            </span>
          </button>
        )}

        {live && (
          <button onClick={() => setLive(false)} style={{
            position: 'absolute', top: 8, right: 8, ...miniBtn,
            background: 'rgba(17,19,24,.82)', color: '#fff', borderColor: 'transparent',
          }}>
            操作をやめる
          </button>
        )}

        {tile.external && slow && !loaded && (
          <div style={{
            position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
            padding: 20, textAlign: 'center', background: 'var(--surface)',
          }}>
            <div>
              <div style={{ fontSize: 28, marginBottom: 8 }}>{tile.icon}</div>
              <p style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.7, marginBottom: 12 }}>
                このシステムは枠の中での表示を許可していないようです。<br />
                別のタブで開いてご利用ください。
              </p>
              <a href={tile.href} target="_blank" rel="noopener noreferrer" style={{ ...miniBtn, textDecoration: 'none' }}>
                ↗ 別タブで開く
              </a>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export default function PortalPage() {
  const { data: session } = useSession()
  const view = roleToView((session?.user as any)?.role)
  const [kyohaiUrl, setKyohaiUrl] = useState('')
  const [expanded, setExpanded] = useState<Tile | null>(null)

  // 共配システムは別のシステムなので、枠にはそのシステム自体を直接出す
  useEffect(() => {
    fetch('/api/inventory')
      .then(r => r.ok ? r.json() : null)
      .then(d => { if (d?.settings?.kyohaiUrl) setKyohaiUrl(d.settings.kyohaiUrl) })
      .catch(() => {})
  }, [])

  const tiles: Tile[] = tilesForView(view).map(t =>
    t.key === 'kyohai' && kyohaiUrl ? { ...t, src: kyohaiUrl } : t,
  )

  // 拡大表示中はEscapeで閉じ、背面のスクロールを止める
  useEffect(() => {
    if (!expanded) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setExpanded(null) }
    window.addEventListener('keydown', onKey)
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = prev }
  }, [expanded])

  return (
    <AppShell>
      <div style={{ marginBottom: 16 }}>
        <h1 style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>ポータル</h1>
        <p style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.7 }}>
          各システムのトップ画面をそのまま並べています。枠をクリックすればその場で操作でき、
          「拡大」で大きく、「別タブ」で独立した画面として開けます。
        </p>
      </div>

      <div style={{
        display: 'grid', gap: 16,
        gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))',
      }}>
        {tiles.map(t => <Preview key={t.key} tile={t} onExpand={() => setExpanded(t)} />)}
      </div>

      {/* 拡大表示 */}
      {expanded && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.6)', zIndex: 60, padding: '2vh 2vw' }}
          onClick={e => { if (e.target === e.currentTarget) setExpanded(null) }}
        >
          <div style={{
            background: 'var(--surface)', borderRadius: 12, height: '96vh',
            display: 'flex', flexDirection: 'column', overflow: 'hidden',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', borderBottom: '1px solid var(--border)' }}>
              <span style={{ fontSize: 20 }}>{expanded.icon}</span>
              <div style={{ flex: 1, fontSize: 14, fontWeight: 700 }}>{expanded.title}</div>
              <a href={expanded.href} target="_blank" rel="noopener noreferrer" style={{ ...miniBtn, textDecoration: 'none' }}>
                ↗ 別タブ
              </a>
              <button onClick={() => setExpanded(null)} style={miniBtn}>× 閉じる</button>
            </div>
            <iframe
              src={expanded.src || `${expanded.href}${expanded.href.includes('?') ? '&' : '?'}embed=1`}
              title={expanded.title}
              style={{ border: 'none', flex: 1, width: '100%' }}
            />
          </div>
        </div>
      )}
    </AppShell>
  )
}

const miniBtn: any = {
  background: 'var(--surface)', color: 'var(--fg)', border: '1px solid var(--border)',
  borderRadius: 6, padding: '5px 10px', fontSize: 11, fontWeight: 600, cursor: 'pointer',
  whiteSpace: 'nowrap',
}

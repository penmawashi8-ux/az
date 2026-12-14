'use client'

import { Component, type ReactNode } from 'react'

// 一覧ページで例外が起きても真っ白にせず、原因と復旧ボタンを出す
// （スマホに残った連続応募モードの途中状態などが原因のことが多いので、それだけを消して開き直せるようにする）
const RESETTABLE = ['kensho.run.v1', 'kensho.manualX.v1']

export default class KenshoBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  reset = () => {
    try {
      RESETTABLE.forEach((k) => localStorage.removeItem(k))
    } catch {
      /* ignore */
    }
    location.replace(location.pathname)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <main style={{ padding: 16, maxWidth: 560, margin: '0 auto', fontSize: 15, lineHeight: 1.7 }}>
        <h1 style={{ fontSize: 20 }}>表示中にエラーが起きました</h1>
        <p>このスマホに残っている「連続応募モードの途中の状態」などが原因のことがあります。下のボタンでその部分だけを消して開き直せます（応募済みの記録や自動入力設定は消えません）。</p>
        <button onClick={this.reset} style={{ padding: '12px 16px', fontSize: 16, borderRadius: 8, border: '1px solid #888', background: '#fff', color: '#000' }}>
          途中の状態をリセットして開き直す
        </button>
        <p style={{ marginTop: 16, fontSize: 12, color: '#666', wordBreak: 'break-all' }}>エラー内容（直らない場合はこの画面のスクショを送ってください）：{String(this.state.error?.message || this.state.error)}</p>
      </main>
    )
  }
}

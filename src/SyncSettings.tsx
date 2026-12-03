import { useState } from 'react'
import { ArrowLeft, CloudArrowUp, FileArrowUp } from '@phosphor-icons/react'
import type { SyncPairing, SyncStatus } from './lib/persistence'

type Props = {
  status: SyncStatus
  busy: boolean
  feedback: string
  onBack(): void
  onConnect(config: SyncPairing): Promise<void>
  onSync(): Promise<void>
}

export function SyncSettings({ status, busy, feedback, onBack, onConnect, onSync }: Props) {
  const [url, setUrl] = useState(status.url ?? '')
  const [token, setToken] = useState('')
  const [certificate, setCertificate] = useState('')
  const [fileError, setFileError] = useState('')
  const [advanced, setAdvanced] = useState(false)

  async function importPairing(file?: File) {
    if (!file) return
    try {
      if (file.size > 16000) throw new Error()
      const parsed = JSON.parse(await file.text()) as Partial<SyncPairing>
      if (typeof parsed.url !== 'string' || typeof parsed.token !== 'string' || typeof parsed.certificate !== 'string') throw new Error()
      setUrl(parsed.url); setToken(parsed.token); setCertificate(parsed.certificate); setFileError('')
    } catch { setFileError('无法读取此配对文件。') }
  }

  return <main className="onboarding-view sync-view">
    <header className="onboarding-back"><button className="back-button" onClick={onBack}><ArrowLeft size={17} />返回</button></header>
    <div className="onboarding-scroll"><div className="onboarding-content">
      <h1>跨设备同步</h1>
      <p className="onboarding-intro">在其他设备上继续对话和创作。模型配置随账号更新，API 密钥保存在各自的设备上。</p>
      {status.url && <div className="sync-status">
        <CloudArrowUp size={22} />
        <div><strong>{status.url}</strong><small>{status.lastSync ? `上次同步 ${new Date(status.lastSync).toLocaleString('zh-CN')}` : '等待首次同步'}</small></div>
        <button className="onboarding-fetch" type="button" disabled={busy} onClick={() => void onSync()}>{busy ? '同步中…' : '立即同步'}</button>
      </div>}
      <form onSubmit={event => {
        event.preventDefault()
        void onConnect({ url: url.trim(), token: token.trim(), certificate }).then(() => setToken('')).catch(() => {})
      }}>
        <label className="sync-import"><FileArrowUp size={19} /><span>导入配对文件</span><input type="file" accept=".json,application/json" onChange={event => void importPairing(event.currentTarget.files?.[0])} /></label>
        <label className="onboarding-field"><span>服务地址</span><input type="url" autoComplete="off" placeholder="https://192.168.1.7:8943" value={url} onChange={event => setUrl(event.target.value)} required /></label>
        <label className="onboarding-field"><span>设备凭证</span><input type="password" autoComplete="new-password" value={token} onChange={event => setToken(event.target.value)} required /></label>
        <button type="button" className="onboarding-manual" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>自签名证书{certificate ? ' · 已填写' : ''}</button>
        {advanced && <label className="onboarding-field"><span>服务器证书 PEM</span><textarea rows={4} value={certificate} onChange={event => setCertificate(event.target.value)} /></label>}
        {fileError && <p className="onboarding-error" role="alert">{fileError}</p>}
        <p className="sync-feedback" role="status">{feedback}</p>
        <div className="onboarding-actions"><button type="submit" disabled={busy || !url.trim() || !token.trim()}>{busy ? '连接中…' : status.url ? '更新连接' : '连接并同步'}</button></div>
      </form>
    </div></div>
  </main>
}

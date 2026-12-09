import React, { useCallback, useEffect, useState } from 'react'
import { Button, DatePicker, Input, InputNumber, Modal, Popconfirm, Radio, RadioGroup, Select, SideSheet, Spin, Table, Toast } from '@douyinfe/semi-ui'
import { api } from '../api'
import { fmtTime } from '../utils'

interface Batch { id: number; from: string; to: string; size: number; createdBy: string; createdAt: number; checked: number; ok: number; accuracy: number | null }
interface Item {
  seq: number; issueId: number | null; summary: string; roomName: string; day: string; status: string; handlerName: string; msgCount: number
  verdict: 'ok' | 'bad' | null; note: string; checkedBy: string; checkedAt: number
}

const pad = (n: number): string => String(n).padStart(2, '0')
const ymd = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const STATUS_TEXT: Record<string, string> = { resolved: '已解决', unresolved: '未解决', ticketed: '已转工单', unknown: '判断不了', handed: '交接完整', handed_part: '交接不完整' }

/**
 * 群问题切分抽查（工单 TK-20261204-0027 验收第 4 条）：随机抽一批群问题，逐个看聊天记录，标「切分对 / 不对」，自动算准确率。
 * 「切分对」= 这个问题的消息都是同一个客户诉求、没把别的问题的消息混进来、也没漏掉这个问题的消息。只核切分，不改任何分数。
 */
const SampleSheet: React.FC<{ deptCode: string; visible: boolean; defaultRange: [Date, Date]; onClose: () => void; onOpenIssue: (id: number) => void }> = ({ deptCode, visible, defaultRange, onClose, onOpenIssue }) => {
  const [batches, setBatches] = useState<Batch[] | null>(null)
  const [sid, setSid] = useState<number | null>(null)
  const [items, setItems] = useState<Item[] | null>(null)
  const [filter, setFilter] = useState<'all' | 'todo' | 'bad'>('all')
  const [newOpen, setNewOpen] = useState(false)
  const [range, setRange] = useState<[Date, Date]>(defaultRange)
  const [size, setSize] = useState(100)
  const [creating, setCreating] = useState(false)

  const loadBatches = useCallback(() => {
    api<Batch[]>('/api/issues/samples', { query: { dept: deptCode } })
      .then((b) => { setBatches(b); setSid((cur) => cur ?? b[0]?.id ?? null) })
      .catch((e) => Toast.error((e as Error).message))
  }, [deptCode])
  const loadItems = useCallback(() => {
    if (!sid) { setItems(null); return }
    api<Item[]>(`/api/issues/samples/${sid}`, { query: { dept: deptCode } }).then(setItems).catch((e) => Toast.error((e as Error).message))
  }, [deptCode, sid])
  useEffect(() => { if (visible) loadBatches() }, [visible, loadBatches])
  useEffect(() => { if (visible) loadItems() }, [visible, loadItems])

  const create = async (): Promise<void> => {
    setCreating(true)
    try {
      const r = await api<{ id: number; size: number }>('/api/issues/samples', { body: { from: ymd(range[0]), to: ymd(range[1]), size }, query: { dept: deptCode } })
      Toast.success(`已随机抽了 ${r.size} 个问题`)
      setNewOpen(false)
      setSid(r.id)
      loadBatches()
    } catch (err) {
      Toast.error((err as Error).message)
    } finally {
      setCreating(false)
    }
  }
  const mark = async (it: Item, verdict: 'ok' | 'bad' | null, note = it.note): Promise<void> => {
    try {
      await api(`/api/issues/samples/${sid}/items/${it.seq}`, { method: 'PUT', body: { verdict, note }, query: { dept: deptCode } })
      setItems((list) => list?.map((x) => (x.seq === it.seq ? { ...x, verdict, note } : x)) ?? null)
      setBatches((bs) => bs?.map((b) => {
        if (b.id !== sid) return b
        const was = it.verdict
        const checked = b.checked + (was ? 0 : 1) - (verdict ? 0 : 1)
        const ok = b.ok + (verdict === 'ok' ? 1 : 0) - (was === 'ok' ? 1 : 0)
        return { ...b, checked, ok, accuracy: checked ? Math.round((ok / checked) * 1000) / 10 : null }
      }) ?? null)
    } catch (err) {
      Toast.error((err as Error).message)
    }
  }
  const remove = async (): Promise<void> => {
    if (!sid) return
    try {
      await api(`/api/issues/samples/${sid}`, { method: 'DELETE', query: { dept: deptCode } })
      Toast.success('已删除这批抽查')
      setSid(null)
      setItems(null)
      loadBatches()
    } catch (err) {
      Toast.error((err as Error).message)
    }
  }

  const cur = batches?.find((b) => b.id === sid)
  const shown = (items || []).filter((x) => filter === 'all' || (filter === 'todo' ? !x.verdict : x.verdict === 'bad'))
  return (
    <SideSheet title="切分抽查" visible={visible} onCancel={onClose} width={860}>
      <div className="stack" style={{ gap: 12 }}>
        <div className="notice" style={{ marginTop: 0 }}>
          随机抽一批群问题，逐个点「看聊天记录」，判断 AI 把这个问题<b>切分得对不对</b>：消息都是同一个客户诉求、没把别的问题的消息混进来、也没漏掉这个问题的消息，就算「对」。
          只核切分，处理人、是否解决不在这里判断，也不改任何分数。准确率 = 对的个数 ÷ 已核的个数，验收要求 100 个里 ≥ 85%。
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Select value={sid ?? undefined} placeholder="还没有抽查" style={{ width: 380 }} onChange={(v) => setSid(Number(v))}
            optionList={(batches || []).map((b) => ({ value: b.id, label: `#${b.id} · ${b.from} ~ ${b.to} · ${b.size} 个 · ${b.createdBy} ${fmtTime(b.createdAt).slice(5, 16)}` }))} />
          <Button theme="solid" onClick={() => setNewOpen(true)}>新抽一批</Button>
          {cur && (
            <Popconfirm title="删除这批抽查？" content="核对结果一起删掉，群问题本身不受影响。" onConfirm={() => void remove()}>
              <Button type="danger" theme="borderless">删除这批</Button>
            </Popconfirm>
          )}
        </div>
        {cur && (
          <div className="panel" style={{ margin: 0 }}>
            已核 <b>{cur.checked}</b> / {cur.size} 个，切分对 <b>{cur.ok}</b> 个，不对 <b>{cur.checked - cur.ok}</b> 个；
            准确率 <b style={{ fontSize: 18, color: cur.accuracy == null ? undefined : cur.accuracy >= 85 ? '#2F6B47' : '#9C3B26' }}>{cur.accuracy == null ? '—' : `${cur.accuracy}%`}</b>
            {cur.accuracy != null && <span className="kpi-cell-sub">（验收线 85%{cur.checked < cur.size ? '，还没核完' : cur.accuracy >= 85 ? '，达标' : '，没达标'}）</span>}
          </div>
        )}
        {items && (
          <RadioGroup type="button" value={filter} onChange={(e) => setFilter(e.target.value as 'all' | 'todo' | 'bad')}>
            <Radio value="all">全部 {items.length}</Radio>
            <Radio value="todo">还没核 {items.filter((x) => !x.verdict).length}</Radio>
            <Radio value="bad">不对的 {items.filter((x) => x.verdict === 'bad').length}</Radio>
          </RadioGroup>
        )}
        {!batches ? <Spin /> : !sid ? <div className="form-hint">还没有抽查，点「新抽一批」。</div> : !items ? <Spin /> : (
          <Table rowKey="seq" size="small" dataSource={shown} pagination={false}
            columns={[
              { title: '#', dataIndex: 'seq', width: 46 },
              {
                title: '问题', key: 'q',
                render: (_: unknown, r: Item) => (
                  <div>
                    <div>{r.summary}</div>
                    <div className="kpi-cell-sub">
                      {r.day} · {r.roomName} · {r.msgCount} 条消息 · {STATUS_TEXT[r.status] || r.status || '—'}{r.handlerName ? ` · ${r.handlerName}` : ''}
                      {r.issueId && <> · <a className="kpi-link" onClick={() => onOpenIssue(r.issueId!)}>看聊天记录</a></>}
                    </div>
                    {r.verdict === 'bad' && (
                      <Input size="small" style={{ marginTop: 4 }} placeholder="哪里不对（可选）：比如混进了另一个客户的问题、漏了后面的追问" defaultValue={r.note}
                        onBlur={(e) => { if (e.target.value !== r.note) void mark(r, 'bad', e.target.value) }} />
                    )}
                  </div>
                )
              },
              {
                title: '切分', key: 'v', width: 170,
                render: (_: unknown, r: Item) => (
                  <div style={{ display: 'flex', gap: 4 }}>
                    <Button size="small" theme={r.verdict === 'ok' ? 'solid' : 'light'} type={r.verdict === 'ok' ? 'primary' : 'tertiary'} onClick={() => void mark(r, r.verdict === 'ok' ? null : 'ok')}>对</Button>
                    <Button size="small" theme={r.verdict === 'bad' ? 'solid' : 'light'} type={r.verdict === 'bad' ? 'danger' : 'tertiary'} onClick={() => void mark(r, r.verdict === 'bad' ? null : 'bad')}>不对</Button>
                    {r.verdict && <span className="kpi-cell-sub" style={{ alignSelf: 'center' }}>{r.checkedBy}</span>}
                  </div>
                )
              }
            ]} />
        )}
      </div>
      <Modal title="新抽一批" visible={newOpen} onCancel={() => setNewOpen(false)} onOk={() => void create()} okText="随机抽" confirmLoading={creating}>
        <div className="stack" style={{ gap: 12, paddingBottom: 8 }}>
          <div className="manual-row">
            <div className="manual-label"><b>问题开始日期</b><em>从这段日期的群问题里随机抽</em></div>
            <DatePicker type="dateRange" value={range} style={{ width: 260 }} onChange={(v) => { if (Array.isArray(v) && v[0] && v[1]) setRange([v[0] as Date, v[1] as Date]) }} />
          </div>
          <div className="manual-row">
            <div className="manual-label"><b>抽几个</b><em>验收要求 100 个</em></div>
            <InputNumber min={10} max={300} value={size} onChange={(v) => setSize(Number(v) || 100)} style={{ width: 120 }} suffix="个" />
          </div>
        </div>
      </Modal>
    </SideSheet>
  )
}

export default SampleSheet

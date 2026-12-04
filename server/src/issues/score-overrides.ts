/**
 * 群问题评分明细里主管改的分：首次响应、平均响应、处理时效、是否解决四项，每项可以改成「得该项分值的百分之几」并写理由。
 * 按问题的第一条消息（room_id + anchor_msg_id）对应，重新分析后问题编号变了也能找回。
 * 改过的分算进处理人的第二项（首响 / 均响 / 处理时效按改后的百分比平均，闭环率按改后的计分），会话记录里的单题分也跟着变。
 */
import { query } from '../db'

export type IssueItem = 'firstResp' | 'avgResp' | 'timeliness' | 'closure'
export const ISSUE_ITEMS: IssueItem[] = ['firstResp', 'avgResp', 'timeliness', 'closure']
export const ISSUE_ITEM_NAME: Record<IssueItem, string> = { firstResp: '首次响应', avgResp: '平均响应', timeliness: '处理时效', closure: '是否解决' }

export interface ItemOverride { pct: number; reason: string; by: string; at: number }
export type IssueOverrides = Partial<Record<IssueItem, ItemOverride>>

/** 部门里全部改过分的问题：问题编号 → 各项改分 */
export async function issueScoreOverrides(deptId: number): Promise<Map<number, IssueOverrides>> {
  const rows = await query<{ id: number; item: string; pct: string; reason: string; updated_by: string; updated_at: number }>(
    `SELECT i.id, o.item, o.pct, o.reason, o.updated_by, o.updated_at
     FROM wg_issue_score_overrides o
     JOIN wg_issues i ON i.department_id = o.department_id AND i.room_id = o.room_id AND i.anchor_msg_id = o.anchor_msg_id
     WHERE o.department_id = ?`,
    [deptId]
  )
  const out = new Map<number, IssueOverrides>()
  for (const r of rows) {
    if (!ISSUE_ITEMS.includes(r.item as IssueItem)) continue
    const m = out.get(Number(r.id)) || {}
    m[r.item as IssueItem] = { pct: Number(r.pct), reason: r.reason, by: r.updated_by, at: Number(r.updated_at) }
    out.set(Number(r.id), m)
  }
  return out
}

/** 只要百分比（算分用） */
export const pctOf = (ov: IssueOverrides | undefined): Partial<Record<IssueItem, number>> | undefined => {
  if (!ov) return undefined
  const out: Partial<Record<IssueItem, number>> = {}
  for (const k of ISSUE_ITEMS) if (ov[k]) out[k] = ov[k]!.pct
  return Object.keys(out).length ? out : undefined
}

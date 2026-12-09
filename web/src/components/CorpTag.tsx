import React from 'react'

/**
 * 企业名缩短显示：去掉「有限公司」这类后缀（「重庆云之雾网络科技有限公司」→「重庆云之雾网络科技」），鼠标放上去看全名。
 * 云雾、涟溯两个机器人各采各企业的群，数据合在一起算，这里标出群 / 员工是哪个企业的。
 */
export const corpShort = (name: string): string => (name || '').replace(/(股份)?有限(责任)?公司$/, '').trim() || name

export const CorpTag: React.FC<{ name?: string; style?: React.CSSProperties }> = ({ name, style }) =>
  name ? <span className="pill-tag muted corp-tag" title={name} style={{ marginRight: 6, ...style }}>{corpShort(name)}</span> : null

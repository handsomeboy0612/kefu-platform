/**
 * 企业微信引用回复的前缀识别（工单 TK-20261204-0027 验收第 2 条）。
 * 企业微信会话存档里的引用回复没有被引用消息的编号，内容是这样的：
 *   这是一条引用/回复消息：
 *   "张三：
 *   原来那条消息"
 *   ------
 *   回复的内容
 * 英文客户端是「This is a quote/reply:」。我们自己的机器人能直接拿到被引用消息的编号（refer_id），
 * 拿不到编号、内容又带这两种前缀的，按前缀识别：标出是引用，拆出被引用的原话和回复内容，再尽量对回原消息。
 */

export type QuoteKind = '' | 'zh' | 'en'

const PREFIXES: Array<{ kind: Exclude<QuoteKind, ''>; re: RegExp }> = [
  { kind: 'zh', re: /^\s*这是一条引用\/回复消息\s*[:：]\s*/ },
  { kind: 'en', re: /^\s*This is a quote\/reply\s*[:：]\s*/i }
]
/** 被引用内容和回复之间的分隔线（一行横线） */
const SEP_RE = /\r?\n\s*-{3,}\s*\r?\n/

export interface ParsedQuote {
  kind: QuoteKind
  /** 被引用的人（能拆出来的话） */
  quotedSender: string
  /** 被引用的原话 */
  quoted: string
  /** 真正回复的内容（没有分隔线时就是前缀后面的全部） */
  reply: string
}

export function quoteKind(content: string): QuoteKind {
  for (const p of PREFIXES) if (p.re.test(content || '')) return p.kind
  return ''
}

export function parseQuote(content: string): ParsedQuote {
  const text = content || ''
  for (const p of PREFIXES) {
    if (!p.re.test(text)) continue
    const rest = text.replace(p.re, '')
    const parts = rest.split(SEP_RE)
    let quoted = parts.length > 1 ? parts[0] : ''
    const reply = (parts.length > 1 ? parts.slice(1).join('\n------\n') : rest).trim()
    // 去掉引号：「"张三：原话"」
    quoted = quoted.trim().replace(/^["“「『]/, '').replace(/["”」』]$/, '').trim()
    let quotedSender = ''
    const m = /^([^\n:：]{1,40})[:：]\s*\n?([\s\S]*)$/.exec(quoted)
    if (m && m[2].trim()) {
      quotedSender = m[1].trim()
      quoted = m[2].trim()
    }
    return { kind: p.kind, quotedSender, quoted, reply }
  }
  return { kind: '', quotedSender: '', quoted: '', reply: text }
}

const norm = (s: string): string => (s || '').replace(/\s+/g, '')

/**
 * 按被引用的原话在之前的消息里找原消息（同一个群、时间更早；原话太短不找，免得对错）。
 * 找到返回原消息编号，找不到返回空字符串。
 */
export function findQuoted(q: ParsedQuote, before: Array<{ msg_id: string; content: string; sender_name?: string }>): string {
  const key = norm(q.quoted)
  if (key.length < 4) return ''
  for (let i = before.length - 1; i >= 0; i--) {
    const c = norm(before[i].content)
    if (!c) continue
    if (c === key || (key.length >= 8 && (c.includes(key) || (key.includes(c) && c.length >= 8)))) return before[i].msg_id
  }
  return ''
}

import type { ResolvedPos } from '@tiptap/pm/model'
import type { Page } from '../data'

export type MenuKind = 'slash' | 'reference' | 'blockReference' | 'embed' | 'plus' | 'toolbar'
export type MenuQuery = { kind: MenuKind, query: string, start: number }

export const blockCommands = [
  ['p','正文','T','wb','文本 段落 paragraph text'],
  ['h1','一级标题','H1','h1','heading title 标题1 biaoti bt bt1'],
  ['h2','二级标题','H2','h2','heading title 标题2 biaoti bt2'],
  ['h3','三级标题','H3','h3','heading title 标题3 biaoti bt3'],
  ['h4','四级标题','H4','h4','heading title 标题4 bt4'],
  ['h5','五级标题','H5','h5','heading title 标题5 bt5'],
  ['h6','六级标题','H6','h6','heading title 标题6 bt6'],
  ['bullet','无序列表','list','lb','bullet list liebiao wxlb'],
  ['ordered','有序列表','ordered','szlb','数字列表 ordered list liebiao'],
  ['task','待办列表','task','dblb','task todo 任务清单 daiban'],
  ['snippet','常用清单','task','snippet','片段 模板 巡检 摘录 会议 qingdan'],
  ['footnote','插入脚注','link','footnote','脚注 复用 引用 jz jiaozhu fn'],
  ['quote','引用','quote','yswz','引述文字 quote yinyong'],
  ['image','图片','image','tp','image tupian photo'],
  ['file','附件','attach','fj','attachment file fujian'],
  ['table','普通表格','table','jdbg','简单表格 table simpletable biaoge'],
  ['recent','最近图片','image','recent','素材 复用 zuijin'],
  ['mermaid','Mermaid 图表','code','mermaid','流程图 时序图'],
  ['code','代码块','code','dmpd','代码片段 code daima'],
  ['toc','页面目录','outline','toc','yemianmulu ymml mulu'],
  ['date','当前日期','today','rq','today riqi 今天'],
  ['time','当前时间','clock','sj','shijian'],
  ['week','当前星期几','today','xq','xingqi 周几'],
  ['now','当前日期和时间','clock','xz','xianzai 现在'],
  ['search','打开工作区搜索','panel','search','sousuo 搜索 查找'],
  ['graph','打开页面关系图','panel','network','ymgxt 关系图'],
  ['mindmap','打开大纲思维导图','panel','mindmap','swdt naotu brainmap 脑图'],
  ['present','进入演示模式','panel','present','yanshi 幻灯片'],
  ['page','新建子页面','page','page','ym yemian 页面 子页'],
  ['embed','嵌入原文','link','embed','只读 qianru qr 原文'],
  ['rule','分割线','rule','fgx','divider horizontal rule fengexian'],
]

// Conversion targets only affect an existing text block. Keep ordinary slash
// commands (including the order of headings) unchanged.
const convertAliases = [
  ['taskList','待办列表','task','zhdb'],
  ['paragraph','正文','T','zhwb'],
  ['bulletList','无序列表','list','zhlb'],
  ['orderedList','有序列表','ordered','zhszlb'],
  ['blockquote','引用','quote','zhyswz'],
  ...['zhzbt','zhdbt','zhzhbt','zhxbt','zhh5','zhh6'].map((alias,i) =>
    ['h'+(i+1),'标题 H'+(i+1),'H'+(i+1),alias]),
]

// The first number is the column count. Reject overlarge requests instead
// of silently clamping them or substituting the default table.
export function tableSize(query: string) {
  const size = /^(10|[1-9])[x*×](10|[1-9])$/i.exec(query.trim())
  if (size) return { cols: Number(size[1]), rows: Number(size[2]) }
}

// Materialize the time when the command is confirmed, in device local time.
export function localStamp(key: string, now = new Date()) {
  const two = (n: number) => String(n).padStart(2, '0')
  const date = [now.getFullYear(), two(now.getMonth()+1), two(now.getDate())].join('-')
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(two).join(':')
  switch (key) {
    case 'date': return date
    case 'time': return time
    case 'week': return '星期' + '日一二三四五六'[now.getDay()]
    case 'now': return date + ' ' + time
  }
}

// Bound the scan to the current command, even at the end of a long chapter.
export function typedCommand(pos: ResolvedPos): MenuQuery | undefined {
  const parent = pos.parent
  if (!parent.isTextblock || parent.type.spec.code || pos.marks().some(m => m.type.name === 'code')) return
  const text = parent.textBetween(Math.max(0,pos.parentOffset-66),pos.parentOffset,'','\n')
  if (parent.type.name === 'paragraph' || parent.type.name === 'heading') {
    // Chinese enumeration commas in a sentence and slashes inside a URL stay literal.
    const start = pos.parentOffset <= 33 && /^[/、]/.test(text) ? 0 : text.search(/(?<=\s)\/[^/、\s]{0,32}$/)
    if (start >= 0 && /^[/、][^/、\s]{0,32}$/.test(text.slice(start))) {
      const query = text.slice(start+1)
      if (parent.type.name === 'paragraph' || /^zh/i.test(query))
        return {kind: 'slash', start: pos.pos - text.length + start, query}
    }
  }
  if (pos.marks().some(m => m.type.name === 'link')) return
  if (parent.type.name==='paragraph' && pos.depth===1 && pos.parentOffset===parent.content.size && pos.parentOffset<=66) {
    const match=/^(?:\{\{|｛｛)([^{}｛｝\n]{0,64})$/.exec(text)
    if (match) return {kind:'embed', start:pos.start(), query:match[1]}
  }
  const block = /(?:\(\(|（（)([^()（）\n]{0,64})$/.exec(text)
  if (block) return {kind:'blockReference', start: pos.pos - block[0].length, query: block[1]}
  const match = /(?:\[\[|【【)([^\[\]【】\n]{0,64})$/.exec(text)
  if (match) {
    return {kind: 'reference', start: pos.pos - match[0].length, query: match[1]}
  }
}

export function inlineCommand(menu?: MenuQuery | null) {
  return menu?.kind === 'slash' || menu?.kind === 'reference' || menu?.kind === 'blockReference' || menu?.kind === 'embed'
}

export function menuOptions(menu: MenuQuery, pages: Map<string,Page>,
  hits: {pageId: string, blockId: string, title: string, text: string}[] = []) {
  if (menu.kind === 'blockReference' || menu.kind === 'embed') {
    return hits.map(hit => ({
      key: '/p/' + hit.pageId + '#b-' + hit.blockId,
      label: hit.text.replace(/\s+/g, ' ').trim(), sign: 'page', hint: hit.title,
    }))
  }
  const q = menu.query.trim().toLowerCase()
  if (menu.kind !== 'reference') {
    if (menu.kind === 'slash' && q.startsWith('zh')) {
      const filter = q === 'zhw' ? '' : q.slice(2)
      return convertAliases.filter(([key,label, ,alias]) =>
        alias.slice(2).startsWith(filter) || key.toLowerCase().startsWith(filter) || label.toLowerCase().includes(filter))
        .map(([key,label,sign,alias]) => ({key:'convert:'+key, label:'转为'+label, sign, hint:'/'+alias}))
    }
    const size = tableSize(q)
    if (size) return [{key: 'table', label: `表格 · ${size.cols} 列 ${size.rows} 行`, sign: 'table', hint: '/' + q}]
    const rank = ([key, , , alias, terms]: string[]) =>
      key === q || alias === q || terms.split(' ').includes(q) ? 0 : key.startsWith(q) || alias.startsWith(q) ? 1 : 2
    return blockCommands.filter(c => c.join(' ').toLowerCase().includes(q))
      .sort((a,b) => rank(a) - rank(b))
      .map(([key,label,sign,alias]) => ({key, label, sign, hint: '/' + alias}))
  }
  const results = []
  for (const page of pages.values()) {
    if (page.deletedAt || !page.title.toLowerCase().includes(q)) continue
    const parent = page.parentId && pages.get(page.parentId)
    results.push({key: page.id, label: page.title, sign: 'page', hint: parent ? parent.title : '根目录'})
    if (results.length === 30) break
  }
  return results
}

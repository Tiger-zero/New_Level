import { useState } from 'react'
import { blockCommands } from './editor/commands'
import './command-help.css'

const headings = blockCommands.filter(([key]) => /^h[1-6]$/.test(key))
const blocks = blockCommands.filter(command => !headings.includes(command))

export default function CommandHelp() {
  const [topic, setTopic] = useState('标题')
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
  return <article className="ws-command-help">
    <p>在正文段首输入 <code>/</code> 或 <code>、</code> 打开菜单。继续输入可筛选命令，用 <kbd>↑</kbd> <kbd>↓</kbd> 选择，按 <kbd>Enter</kbd> 确认。按 <kbd>Esc</kbd> 关闭并保留原文。</p>
    <p className="ws-help-example">试一试　输入 <code>/h1</code> 后按 <kbd>Enter</kbd>，再写一级标题。写完按回车，下一段继续写正文。</p>
    <div className="ws-help-topics" role="group" aria-label="帮助主题">
      {['标题', '内容块', '目录与查找', '阅读与速记'].map(name =>
        <button key={name} type="button" aria-pressed={topic === name} onClick={() => setTopic(name)}>{name}</button>)}
    </div>
    {topic === '标题' && <>
      <p>新建标题可用命令或 Markdown。已有文字可直接用组合键换级，<kbd>{mod} + Shift + 0</kbd> 恢复正文。</p>
      <table>
        <thead><tr><th>级别</th><th>命令</th><th>行首输入</th><th>转换当前段落</th></tr></thead>
        <tbody>{headings.map(([key, label, , alias]) =>
          <tr key={key}>
            <td>{label}</td><td><code>/{alias}</code></td>
            <td><code>{'#'.repeat(Number(key[1]))}</code> 空格</td>
            <td><kbd>{mod} + Shift + {key[1]}</kbd></td>
          </tr>)}</tbody>
      </table>
    </>}
    {topic === '内容块' && <>
      <p>可以输入命令，也可以在斜杠后输入中文名称。输入 <code>/待办</code> 和 <code>/dblb</code> 都能找到待办列表。</p>
      <dl>{blocks.map(([key, label, , alias]) =>
        <div key={key}><dt>{label}</dt><dd><code>/{alias}</code></dd></div>)}</dl>
    </>}
    {topic === '目录与查找' && <>
      <h3>插入页面目录</h3>
      <p>在独立段落输入 <code>/toc</code> 后回车，或直接键入 <code>[toc]</code>。目录跟随正文标题更新，点击条目可跳转。大纲设置可控制长标题换行、自动编号和子页面显示。</p>
      <h3>收起目录或正文</h3>
      <p>大纲左箭头只收起下级标题。点「…」可全部折叠或展开。要隐藏正文，点标题右侧的「折叠章节」。</p>
      <p>选中大纲标题后，用 <kbd>↑</kbd> <kbd>↓</kbd> 选择，<kbd>←</kbd> <kbd>→</kbd> 收起或展开，回车跳转。标题显示不全时，悬停或用键盘聚焦可看全文，触屏可点旁边的信息图标。</p>
      <h3>引用其他页面</h3>
      <p>输入 <code>[[</code> 或 <code>【【</code> 和页名，选择后按回车。编辑时按住 <kbd>{mod}</kbd> 点击打开链接，手机阅读时直接点按。</p>
      <h3>查找页面和正文</h3>
      <p>按 <kbd>{mod} + K</kbd> 搜索，也可以先选中一段文字再搜索。遇到同名页面，可看结果下方的上级路径。打开正文命中时，目标段落会短暂高亮。</p>
    </>}
    {topic === '阅读与速记' && <>
      <h3>今日速记</h3>
      <p>点击侧栏的日历按钮，或从右上角「…」选择「今日速记」。首次使用会按设备当天日期新建每日计划。同一账号当天再点，改过页名也能回到原页。</p>
      <p>此入口需要联网。离线时从页面树打开已访问的笔记。若速记已移入回收站，请先恢复。</p>
      <h3>专注阅读</h3>
      <p>按 <kbd>F8</kbd> 进入或退出专注模式。工具栏空闲时自动隐藏，移动鼠标、轻触或按键即可唤回。点「显示大纲」可临时选章，跳转后大纲自动收起。</p>
      <h3>预览链接和图片</h3>
      <p>悬停在内部链接上，或把光标放在链接中按 <kbd>Alt + Enter</kbd> 查看摘要。手机上点链接旁的「预览」。</p>
      <p>双击图片或点「查看大图」。用 <kbd>+</kbd> 和 <kbd>−</kbd> 缩放，<kbd>0</kbd> 复位，<kbd>Esc</kbd> 返回原文。</p>
    </>}
    <p className="ws-help-note">随时按 <kbd>{mod} + /</kbd> 或点击侧栏底部的「帮助」查看本页。</p>
  </article>
}

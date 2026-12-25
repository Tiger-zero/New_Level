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
      {['标题', '内容块', '目录与查找'].map(name =>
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
      <h3>引用其他页面</h3>
      <p>输入 <code>[[</code> 或 <code>【【</code> 和页名，选择后按回车。编辑时按住 <kbd>{mod}</kbd> 点击打开链接，手机阅读时直接点按。</p>
      <h3>查找页面和正文</h3>
      <p>按 <kbd>{mod} + K</kbd> 打开搜索。可以先选中一段文字，再按快捷键搜索它。仅查页名时也可以用侧栏的快速筛选。</p>
    </>}
    <p className="ws-help-note">随时按 <kbd>{mod} + /</kbd> 或点击侧栏底部的「帮助」查看本页。</p>
  </article>
}

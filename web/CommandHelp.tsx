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
      {['标题', '内容块', '目录与查找', '阅读与速记', '分享与协作'].map(name =>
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
      <p>把光标放在待办文字中，按 <kbd>{mod} + Enter</kbd> 可勾选或取消当前任务。选择子任务时，上级任务保持原样。</p>
      <dl>{blocks.map(([key, label, , alias]) =>
        <div key={key}><dt>{label}</dt><dd><code>/{alias}</code></dd></div>)}</dl>
      <h3>清单与块转换</h3>
      <p><code>/snippet</code> 打开常用清单，选择后插入独立副本。点击正文段落或标题左侧的六点按钮，点「转换为」可改成标题、引用或待办，已有文字和链接会保留。</p>
      <h3>自定表格大小</h3>
      <p>拖选相邻单元格，点击工具栏的「合并单元格」。选中合并后的单元格可拆分。把鼠标移到列边缘，出现竖线后左右拖动可调宽。Markdown 会展平合并单元格并忽略列宽。</p>
      <p>先写列数，再写行数。<code>/5x2</code> 插入 5 列 2 行，<code>/2*3</code> 插入 2 列 3 行。行数和列数都可选 1 到 10，第一行是表头。<code>/table</code> 默认插入 3 列 3 行。</p>
      <h3>插入日期和时间</h3>
      <p>也可用 <code>/date</code> 或 <code>/today</code> 插入日期，<code>/time</code> 插入时间，<code>/week</code> 插入星期，<code>/now</code> 同时插入日期和时间。按确认时的设备时间填入，之后保持原样。</p>
    </>}
    {topic === '目录与查找' && <>
      <h3>插入页面目录</h3>
      <p>在独立段落输入 <code>/toc</code> 后回车，或直接键入 <code>[toc]</code>。目录跟随正文标题更新，点击条目可跳转。大纲设置可控制长标题换行、自动编号和子页面显示。</p>
      <h3>收起目录或正文</h3>
      <p>大纲左箭头只收起下级标题。点「…」可全部折叠或展开。要隐藏正文，点标题右侧的「折叠章节」。</p>
      <p>选中大纲标题后，用 <kbd>↑</kbd> <kbd>↓</kbd> 选择，<kbd>←</kbd> <kbd>→</kbd> 收起或展开，回车跳转。标题显示不全时，悬停或用键盘聚焦可看全文，触屏可点旁边的信息图标。</p>
      <h3>引用其他页面</h3>
      <p>输入 <code>[[</code> 或 <code>【【</code> 和页名，选择后按回车。编辑时按住 <kbd>{mod}</kbd> 点击打开链接，手机阅读时直接点按。</p>
      <p>输入 <code>((</code> 或 <code>（（</code> 和正文关键词，用 <kbd>↑</kbd> <kbd>↓</kbd> 选择段落后回车。链接显示所选摘录，原文修改时摘录保持原样。分享时，访客能看到已插入的文字。</p>
      <p>从链接预览或搜索结果点「在右侧打开」，可以边写边查原文。参考页只读，关闭后恢复大纲。手机上从右侧滑出参考页。</p>
      <h3>反向引用</h3>
      <p>在页尾查看哪些笔记引用了当前页，点击摘录定位到引用处。</p>
      <h3>查找页面和正文</h3>
      <p>搜索时选择「最近更新」可按本地日期筛选，起止日都计入，改名或移动页面也算更新。用 <kbd>Alt + Enter</kbd> 在右侧查看结果。清空关键词和日期后，可选「回顾主题」随机打开一篇尚未列入最近访问的笔记。</p>
      <p>按 <kbd>{mod} + K</kbd> 搜索，也可以先选中一段文字再搜索。勾选「本页及子页」可限定范围，按 <kbd>{mod} + Enter</kbd> 在新标签页查看结果。遇到同名页面，可看结果下方的上级路径。打开正文命中时，目标段落会短暂高亮。</p>
    </>}
    {topic === '阅读与速记' && <>
      <h3>统计与编辑保护</h3>
      <p>标题下方显示正文非空白字符数、顶层块数和待办完成进度，子任务也会计入。在电脑上点「编辑保护」或按 <kbd>{mod} + Shift + C</kbd> 锁定或解除本机正文编辑。保护仅用于防误操作，不改变分享权限。</p>
      <h3>工作区快捷键</h3>
      <p><kbd>{mod} + Alt + N</kbd> 新建页面，<kbd>{mod} + {'\\'}</kbd> 切换页面树，<kbd>{mod} + Shift + L</kbd> 切换大纲，<kbd>{mod} + Shift + U</kbd> 显示内容块边界。也可以在工作区设置中调整字号和块边界。</p>
      <h3>我的待办</h3>
      <p>点击侧栏日历旁的勾选图标，按任务或页名筛选已保存的待办。点击文字定位原文，或直接勾选完成。受保护的页面需要先解锁。</p>
      <h3>今日速记</h3>
      <p>在「工作区设置 → 今日速记设置」选择保存目录和模板。可以先建一个页面排好版，再将它选为速记模板。已有的速记不会被改写。</p>
      <p>按 <kbd>Ctrl + ,</kbd>，点击侧栏的日历按钮，或从右上角「…」选择「今日速记」。首次使用会按设备当天日期新建每日计划。同一账号当天再点，改过页名也能回到原页。</p>
      <p>此入口需要联网。离线时从页面树打开已访问的笔记。若速记已移入回收站，请先恢复。</p>
      <h3>专注阅读</h3>
      <p>按 <kbd>F8</kbd> 进入或退出专注模式。工具栏空闲时自动隐藏，移动鼠标、轻触或按键即可唤回。点「显示大纲」可临时选章，跳转后大纲自动收起。</p>
      <h3>预览链接和图片</h3>
      <p>悬停在内部链接上，或把光标放在链接中按 <kbd>Alt + Enter</kbd> 查看摘要。手机上点链接旁的「预览」。</p>
      <p>双击图片或点「查看大图」。用 <kbd>+</kbd> 和 <kbd>−</kbd> 缩放，<kbd>0</kbd> 复位，<kbd>Esc</kbd> 返回原文。</p>
    </>}
    {topic === '分享与协作' && <>
      <h3>让朋友一起改一页笔记</h3>
      <p>在右上角「…」打开「分享与协作」。新链接默认仅可阅读。要让对方免登录修改正文、勾选待办、填表或评论，选择「允许读写」，再创建链接并复制给对方。任何收到链接的人都有对应权限。</p>
      <p>链接只包含当前页和本页附件。选择新权限后要确认更换，旧链接才会失效。要停止分享，点「关闭分享」并确认。已经复制的内容无法收回。</p>
      <h3>逐字同步与多人光标</h3>
      <p>看到「已同步」后即可一起编辑，正文和表格会自动同步。点击其他人的头像定位光标，再点「跟随光标」持续查看对方的编辑位置。按 Esc 退出跟随。按 <kbd>{mod} + Z</kbd> 撤销自己的编辑。只读访客看不到在线光标。</p>
      <p>断网时请保留窗口，等到「已同步」再关闭或刷新。若站点显示「保存修改」，请手动保存。出现冲突时可以「合并并核对」，或先复制自己的修改，再载入新版本。</p>
      <h3>收集答卷</h3>
      <p>收集私人信息时，所有者在「表单」每行写一个问题并保存。访客点「填写表单」后提交，只有所有者能在「收件箱」查看。只收集信息时，先选「允许读写」，再勾选「仅允许提交表单」，创建或更换链接。访客可阅读和填表，无法改正文或评论。作者可按问题组导出 CSV。</p>
      <h3>讨论</h3>
      <p>选中文字后打开「讨论」可带上摘录，点击「定位原段」可返回原文。评论对当前读写链接的访客可见，所有者可以标为已解决。换新链接后，旧讨论仅所有者可见。</p>
    </>}
    <p className="ws-help-note">随时按 <kbd>{mod} + /</kbd> 或点击侧栏底部的「帮助」查看本页。</p>
  </article>
}

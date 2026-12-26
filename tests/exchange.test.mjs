import test, {after} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'vite'
import {unzipSync,zipSync,strToU8,strFromU8} from 'fflate'

// Validate imported JSON with the same Go schema used by HTTP saves.
const dir=mkdtempSync(join(tmpdir(),'thinkflow-exchange-'))
after(()=>rmSync(dir,{recursive:true,force:true}))
const binary=join(dir,'thinkflow')
execFileSync('go',['build','-o',binary,'.'])
const inspectDoc=doc=>execFileSync(binary,['validate-doc'],{input:JSON.stringify(doc),stdio:'pipe'})

const server=await createServer({configFile:false,logLevel:'silent',server:{middlewareMode:true,hmr:false},appType:'custom',optimizeDeps:{noDiscovery:true,include:[]}})
after(()=>server.close())
const {validHref}=await server.ssrLoadModule('/web/editor/schema.ts')
const {readMarkdown,writeMarkdown,textOf}=await server.ssrLoadModule('/web/markdown.ts')
const {checkDoc,pageMarkdown,makePackage,openPackage,importPackage}=await server.ssrLoadModule('/web/portable.ts')
const id=()=>crypto.randomUUID()
const text=(s,marks=[])=>({type:'text',text:s,marks})
const block=(type,content=[],attrs={})=>({type,content,attrs:{id:id(),...attrs}})

test('链接在插入前检查路由大小写与百分号编码，合法目标可由 Go 保存',()=>{
  const uid=id().toUpperCase()
  const linked=href=>({type:'doc',content:[block('paragraph',[text('链接',[{type:'link',attrs:{href}}])])]})
  for(const href of ['/p/'+uid+'#b-'+uid,'#b-'+uid,'/api/assets/'+uid,'https://example.org/完成100%25','mailto:user@example.org']) {
    assert.equal(validHref(href),true,href)
    inspectDoc(linked(href))
  }
  for(const href of ['/P/'+uid,'#B-'+uid,'/API/assets/'+uid,'https://example.org/100%','https://example.org/%2G','https:///missing','mailto:?subject=a']) {
    assert.equal(validHref(href),false,href)
    assert.throws(()=>inspectDoc(linked(href)))
  }
  const {doc,warnings}=readMarkdown('[原文](https://example.org/100%)')
  assert.equal(textOf(doc),'原文')
  assert.ok(warnings.length)
  inspectDoc(doc)
})
test('Markdown 导入保留 GFM 表格、待办、代码和嵌套正文，原始 HTML 不进入编辑器',()=>{
  const md=['## 电控盒安装','','**安装**与[参考书](https://example.org/book)','','- [x] 已核对','- [ ] 待检查','','> 引用','','3. 首项','4. 后项','','| 机型 | 部件 |','|---|---|','| A | 风管 |','','```ts','const count = 2','```','','<script>alert(1)</script>'].join('\n')
  const {doc,warnings}=readMarkdown(md)
  assert.deepEqual(doc.content.map(n=>n.type),['heading','paragraph','taskList','blockquote','orderedList','table','codeBlock'])
  assert.equal(doc.content[2].content[1].attrs.checked,false)
  assert.equal(doc.content[4].attrs.start,3)
  assert.equal(doc.content[6].attrs.language,'ts')
  assert.ok(warnings.some(s=>s.includes('HTML')))
  assert.equal(textOf(doc).includes('alert'),false)
  const serialized=writeMarkdown(doc)
  const again=readMarkdown(serialized.markdown).doc
  assert.equal(textOf(again),textOf(doc))
  assert.notEqual(again.content[0].attrs.id,doc.content[0].attrs.id)
  const target=doc.content[0].attrs.id
  const linked={type:'doc',content:[doc.content[0],block('paragraph',[text('回到章节',[{type:'link',attrs:{href:'#b-'+target}}])])]}
  const anchored=readMarkdown(writeMarkdown(linked,undefined,undefined,true).markdown).doc
  assert.equal(anchored.content[1].content[0].marks[0].attrs.href,'#b-'+anchored.content[0].attrs.id)
  assert.deepEqual(again.content[1].content[0].marks,[{type:'bold'}])
})
test('格式嵌套中的行内代码在预览时降级，正文满足建页校验',()=>{
  const {doc,warnings}=readMarkdown('**前 `M3` 后** 与 [`链接`](https://example.org)')
  assert.doesNotThrow(()=>inspectDoc(doc))
  assert.deepEqual(doc.content[0].content.filter(n=>n.marks?.[0].type==='code').map(n=>n.text),['M3','链接'])
  assert.equal(textOf(doc),'前 M3 后 与 链接')
  assert.deepEqual(doc.content[0].content[0].marks,[{type:'bold'}])
  assert.deepEqual(doc.content[0].content[2].marks,[{type:'bold'}])
  assert.ok(warnings.some(w=>w.includes('行内代码')))
  assert.deepEqual(readMarkdown('`M3`').warnings,[])
})
test('引用式链接和图片、混合待办和空文件均可导入',()=>{
  const aid=id()
  const {doc}=readMarkdown('[资料][m]\n\n![图][f]\n\n[m]: https://example.org/guide\n[f]: /api/assets/'+aid+'\n\n- [x] 待办\n- 普通')
  assert.equal(doc.content[0].content[0].marks[0].attrs.href,'https://example.org/guide')
  assert.equal(doc.content[1].attrs.assetId,aid)
  assert.deepEqual(doc.content.slice(-2).map(n=>n.type),['taskList','bulletList'])
  assert.equal(readMarkdown('').doc.content[0].type,'paragraph')
})
test('Markdown 徽章保留外层链接，空引用及嵌套格式通过预览和服务器校验',()=>{
  const {doc,warnings}=readMarkdown([
    '# 构建', '[![Build](https://example.org/status.png)](https://example.org/build)',
    '[**![中文][logo]**][report]', '[logo]: https://example.org/logo.png\n[report]: https://example.org/report',
    '> <script>omit()</script>', '> [hidden]: https://example.org/secret',
    '无效目标 [标签](#b-d) 和 [网页](https://[])', '结尾',
  ].join('\n\n'))
  checkDoc(doc)
  inspectDoc(doc)
  const [badge,formatted]=doc.content.slice(1,3).map(n=>n.content[0])
  assert.equal(badge.text,'Build')
  assert.deepEqual(badge.marks,[{type:'link',attrs:{href:'https://example.org/build'}}])
  assert.equal(formatted.text,'中文')
  assert.deepEqual(formatted.marks,[{type:'link',attrs:{href:'https://example.org/report'}},{type:'bold'}])
  assert.deepEqual(doc.content.slice(3,5).map(n=>[n.type,n.content[0].type]),[['blockquote','paragraph'],['blockquote','paragraph']])
  assert(!textOf(doc).includes('omit()'))
  assert(textOf(doc).endsWith('无效目标 标签 和 网页结尾'))
  assert(warnings.some(w=>w.includes('图片')) && warnings.some(w=>w.includes('HTML')))
  // A malformed conversion must fail in the preview, before creating a page.
  badge.marks.push({type:'link',attrs:{href:'https://example.org/status.png'}})
  assert.throws(()=>checkDoc(doc))
  assert.throws(()=>inspectDoc(doc))
})
test('Markdown 重新导入时仅重写同源本页块链接，跨页和跨站保持原目标',()=>{
  const origin='https://nas.example:8923',pid=id(),head=block('heading',[text('标题')],{level:2})
  const target='#b-'+head.attrs.id, local='/p/'+pid+target
  const other='/p/'+id()+target
  const outside=[other,origin+other,'https://other.example'+local,'https://nas.example'+local,origin+'/p/'+pid]
  const hrefs=[target,local,origin+local,...outside]
  const doc={type:'doc',content:[head,...hrefs.map((href,i)=>block('paragraph',[text('链接'+i,[{type:'link',attrs:{href}}])]))]}
  const exported=pageMarkdown(doc,pid,origin)
  const {doc:copy,warnings}=readMarkdown(exported.markdown)
  checkDoc(copy)
  inspectDoc(copy)
  assert.deepEqual(warnings,[])
  const updated='#b-'+copy.content[0].attrs.id
  assert.notEqual(updated,target)
  assert.deepEqual(copy.content.slice(1).map(n=>n.content[0].marks[0].attrs.href),[updated,updated,updated,...outside])
  const formatted=readMarkdown('<a id="b-'+head.attrs.id+'"></a>\n\n# 标题\n\n[返回**标题**]('+target+')')
  assert.deepEqual(formatted.warnings,[])
  for(const node of formatted.doc.content[1].content)
    assert.equal(node.marks[0].attrs.href,'#b-'+formatted.doc.content[0].attrs.id)
})
test('Markdown 仅将独立的顶层 [toc] 段落识别为目录，转义文字、代码及引用可往返',()=>{
  const md=['\uFEFF[TOC]  ','## 标题','\\[toc]','&#91;toc]','`[toc]`','```\n[toc]\n```','> [toc]','- [toc]','正文 [toc]'].join('\r\n\r\n')
  const {doc,warnings}=readMarkdown(md)
  assert.deepEqual(warnings,[])
  const exported=writeMarkdown(doc)
  assert.match(exported.markdown,/^\[toc\]\n/)
  assert.deepEqual(exported.warnings,[])
  for(const d of [doc, readMarkdown(exported.markdown).doc]) {
    assert.deepEqual(d.content.map(n=>n.type),['tableOfContents','heading','paragraph','paragraph','paragraph','codeBlock','blockquote','bulletList','paragraph'])
    assert.deepEqual(d.content.slice(2).map(textOf),[...Array(6).fill('[toc]'),'正文 [toc]'])
    assert.equal(d.content[4].content[0].marks[0].type,'code')
    assert.deepEqual(Object.keys(d.content[0].attrs),['id'])
    checkDoc(d)
    inspectDoc(d)
  }
  const linked=readMarkdown('[toc]\n\n[toc]: https://example.org').doc
  assert.equal(linked.content[0].content[0].marks[0].type,'link')
})
test('图文 ZIP 保留动态目录，离线 HTML 用顶层标题生成安全的页内链接',async()=>{
  const origin='https://nas.example'
  const first=block('heading',[text('<标签> & 标题')],{level:2})
  const second=block('heading',[],{level:4})
  const nested=block('heading',[text('引用内')],{level:1})
  const toc=block('tableOfContents')
  const doc={type:'doc',content:[toc,first,block('blockquote',[nested]),second,block('tableOfContents')]}
  const {zip}=await makePackage(doc,'目录',id(),assert.fail,origin)
  const pkg=await openPackage(zip)
  const html=strFromU8(pkg.files['index.html'])
  const navs=[...html.matchAll(/<nav [^>]+>(.*?)<\/nav>/gs)]
  assert.equal(navs.length,2)
  assert.equal(navs[0][1],navs[1][1])
  assert.ok(navs[0][1].includes('href="#b-'+first.attrs.id+'">&lt;标签&gt; &amp; 标题</a>'))
  assert.ok(navs[0][1].includes('href="#b-'+second.attrs.id+'">未命名章节</a>'))
  assert.ok(!navs[0][1].includes(nested.attrs.id))
  assert.equal(html.split('id="b-'+first.attrs.id+'"').length,2)
  assert.equal(strFromU8(pkg.files['document.md']).match(/^\[toc\]$/gm).length,2)
  const imported=await importPackage(pkg,assert.fail,origin)
  assert.equal(imported.content[0].type,'tableOfContents')
  assert.notEqual(imported.content[0].attrs.id,toc.attrs.id)
  inspectDoc(imported)
  for(const invalid of [block('blockquote',[toc]),block('tableOfContents',[text('目录')]),block('tableOfContents',[],{entries:[]})]) {
    const invalidDoc={type:'doc',content:[invalid]}
    assert.throws(()=>checkDoc(invalidDoc))
    assert.throws(()=>inspectDoc(invalidDoc))
  }
})
test('ZIP 离线资源、HTML 转义、哈希及重新导入时的块和附件映射',async()=>{
  const pid=id(),aid=id(),other=id()
  const head=block('heading',[text('电控盒安装')],{level:2})
  const href='/p/'+pid+'#b-'+head.attrs.id
  const png=Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB98AAAAASUVORK5CYII=','base64'))
  const image=block('image',[],{assetId:aid,src:'/api/assets/'+aid,alt:'图 <现场>'})
  const doc={type:'doc',content:[head,image,block('paragraph',[text('回到章节',[{type:'link',attrs:{href}}]),text('另一页',[{type:'link',attrs:{href:'/p/'+other}}]),text('<img src=x onerror=bad()>')]),block('attachment',[],{assetId:aid,name:'风管.png'})]}
  let gets=0
  const {zip}=await makePackage(doc,'组装手册',pid,async()=>{gets++;return {data:png,mime:'image/png'}},'https://nas.example')
  assert.equal(gets,1)
  const pkg=await openPackage(zip)
  const html=strFromU8(pkg.files['index.html']),markdown=strFromU8(pkg.files['document.md'])
  assert.ok(html.includes('href="#b-'+head.attrs.id+'"'))
  assert.ok(html.includes('id="b-'+head.attrs.id+'"'))
  assert.ok(html.includes('&lt;img src=x onerror=bad()&gt;'))
  assert.ok(!html.includes('<img src=x'))
  const imgSource=/<img loading="lazy" src="([^"]+)"/.exec(html)[1]
  assert.deepEqual(pkg.files[imgSource],png)
  assert.ok(markdown.includes(imgSource))
  assert.deepEqual(pkg.manifest.externalLinks,['/p/'+other])
  const newid=id()
  const imported=await importPackage(pkg,async file=>{assert.deepEqual(new Uint8Array(await file.arrayBuffer()),png);return newid},'https://new.example')
  assert.equal(imported.content[1].attrs.src,'/api/assets/'+newid)
  assert.equal(imported.content[3].attrs.assetId,newid)
  assert.notEqual(imported.content[0].attrs.id,head.attrs.id)
  assert.equal(imported.content[2].content[0].marks[0].attrs.href,'#b-'+imported.content[0].attrs.id)
  const bad=unzipSync(zip)
  bad[imgSource]=strToU8('corrupt')
  await assert.rejects(openPackage(zipSync(bad,{level:0})),/校验失败/)
  bad['..\/invalid']=strToU8('')
  await assert.rejects(openPackage(zipSync(bad,{level:0})),/不支持的文件路径/)
})

test('资料包只读取勾选页面，同名页面独立、去重附件，未选链接只保留文字',async()=>{
  const {branch, treePackage}=await server.ssrLoadModule('/web/portable.ts')
  const root=id(), child=id(), other=id(), asset=id(), target=id(), origin='http://nas'
  const page=(id,parentId,deletedAt=null)=>({id,parentId,deletedAt,title:'同名 <script>'})
  const tree=branch(root,[page(root,null),page(child,root),page(other,root),page(id(),child,'yesterday'),page(id(),null)])
  assert.deepEqual(tree.map(p=>[p.id,p.depth]),[[root,0],[child,1],[other,1]])
  const link=href=>text('参考内容',[{type:'link',attrs:{href}}])
  const seen=[]
  let count=0
  const result=await treePackage(tree.slice(0,2),async item=>{
    seen.push(item.id)
    return {type:'doc',content:[
      block('image',[],{assetId:asset, src:'/api/assets/'+asset}),
      block('paragraph',[link(origin+'/p/'+child+'#b-'+target), link('/p/'+other), link(origin+'/share#secret')]),
    ]}
  },async key=>{
    assert.equal(key,asset)
    count++
    return {data:new Uint8Array([0,1]),mime:'image/png'}
  },origin)
  assert.equal(count,1)
  assert.deepEqual(seen,[root,child])
  const files=unzipSync(result.zip)
  assert.equal(Object.keys(files).length,4)
  assert.ok(files['pages/'+child+'.html'])
  assert.ok(strFromU8(files['index.html']).includes('同名 &lt;script&gt;'))
  const html=strFromU8(files['pages/'+root+'.html'])
  assert.ok(html.includes(child+'.html#b-'+target))
  assert.ok(html.includes('../assets/'+asset+'.png'))
  assert.ok(html.includes('参考内容'))
  assert.ok(!html.includes(other) && !html.includes('secret') && !html.includes(origin))
  assert.equal(result.omitted,true)
  await assert.rejects(treePackage(Array(101).fill(tree[0])),/100 页/)
})

test('merged cells keep their position in Markdown and retain spans and widths in portable HTML',async()=>{
  const cell=(s,attrs)=>block('tableCell',[block('paragraph',[text(s)])],attrs)
  const doc={type:'doc',content:[block('table',[
    block('tableRow',[cell('合并',{rowspan:2,colspan:2,colwidth:[120,230]}),cell('右侧')]),
    block('tableRow',[cell('备注')]),
  ])]}
  const {markdown,warnings}=writeMarkdown(doc)
  assert(warnings.some(w=>w.includes('展平合并')))
  assert(warnings.some(w=>w.includes('列宽')))
  assert.equal(textOf(readMarkdown(markdown).doc.content[0].content[1].content[2]),'备注')
  const pkg=await makePackage(doc,'检查表',id(),async()=>assert.fail(),'https://example.org')
  const html=strFromU8(unzipSync(pkg.zip)['index.html'])
  assert(html.includes('colspan="2" rowspan="2"'))
  assert(html.includes('<col style="width:230px">'))
})

test('脚注内的围栏代码、缩进代码和引用里的代码按文字保留，换行与空行可往返',()=>{
  for(const [source,expected] of [
    [['    ~~~txt','    目标温度 26℃','','    允许偏差 ±1℃','    ~~~'],'目标温度 26℃\n\n允许偏差 ±1℃'],
    [['        目标温度 26℃','        允许偏差 ±1℃'],'目标温度 26℃\n允许偏差 ±1℃'],
    [['    > ~~~txt','    > <温度>26℃</温度>','    > ~~~'],'<温度>26℃</温度>'],
  ]) {
    const {doc,warnings}=readMarkdown(['正文[^a]。','','[^a]: 示例','',...source,'','    结束'].join('\r\n'))
    assert.ok(warnings.some(w=>w.includes('脚注中的复杂块')))
    const note=doc.content.at(-1)
    assert.equal(note.type,'footnote')
    assert.equal(textOf(note),'示例\n'+expected+'\n结束')
    assert.ok(note.content.every(node=>node.type==='hardBreak' || (node.type==='text' && !/[\r\n]/.test(node.text))))
    checkDoc(doc)
    inspectDoc(doc)
    const again=readMarkdown(writeMarkdown(doc).markdown).doc
    assert.equal(textOf(again.content.at(-1)),textOf(note))
  }
})

test('脚注多处复用，Markdown 与离线 ZIP 往返后仍可跳转',async()=>{
  const {doc,warnings}=readMarkdown('上册[^a]，下册[^b]，再读[^a]。\n\n[^b]: 第二本\n\n[^a]: **第一本**')
  assert.deepEqual(warnings,[])
  inspectDoc(doc)
  checkDoc(doc)
  const a=doc.content.at(-1).attrs.id
  const refs=doc.content[0].content.filter(n=>n.text==='※')
  assert.equal(refs.length,3)
  assert.equal(refs[0].marks[0].attrs.href,'#b-'+a)
  assert.equal(refs[2].marks[0].attrs.href,'#b-'+a)
  const {markdown}=writeMarkdown(doc)
  assert.match(markdown,/上册\[\^1\]，下册\[\^2\]，再读\[\^1\]。/)
  assert.match(markdown,/\[\^1\]: \*\*第一本\*\*/)
  inspectDoc(readMarkdown(markdown).doc)
  const origin='https://example.org'
  const {zip}=await makePackage(doc,'来源',id(),()=>assert.fail(),origin)
  const files=unzipSync(zip)
  const html=strFromU8(files['index.html'])
  assert(html.includes('id="note-1-2"><a href="#b-'+a+'">[1]</a>'))
  assert(html.includes('href="#note-1-1"') && html.includes('href="#note-1-2"'))
  const copy=await importPackage(await openPackage(zip),()=>assert.fail(),origin)
  assert.notEqual(copy.content.at(-1).attrs.id,a)
  assert.equal(copy.content[0].content[1].marks[0].attrs.href,'#b-'+copy.content.at(-1).attrs.id)
  inspectDoc(copy)
  for (const bad of [
    block('footnote',[],{number:5}),
    block('footnote',[block('paragraph')]),
    block('blockquote',[block('footnote')]),
  ]) {
    const invalid={type:'doc', content:[bad]}
    assert.throws(()=>checkDoc(invalid))
    assert.throws(()=>inspectDoc(invalid))
  }
})

test('脚注与后续文字合并为单个链接时，导出保留文字和每个脚注号',async()=>{
  const note=block('footnote',[text('第一本')])
  const source=block('paragraph',[text('※续※',[{type:'link',attrs:{href:'#b-'+note.attrs.id}}])])
  const doc={type:'doc',content:[source,note]}
  const {markdown}=writeMarkdown(doc)
  assert.match(markdown,/\[\^1\]续\[\^1\]/)
  const {zip}=await makePackage(doc,'书',id(),()=>assert.fail(),'https://example.org')
  const html=strFromU8(unzipSync(zip)['index.html'])
  assert(html.includes('</sup>续<sup id="note-1-2">'))
})

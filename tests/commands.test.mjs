import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Schema } from '@tiptap/pm/model'
import { blockCommands, menuOptions, typedCommand } from '../web/editor/commands.ts'

const schema = new Schema({
  nodes: {
    doc: {content:'block+'},
    paragraph: {group:'block', content:'text*'},
    codeBlock: {group:'block', content:'text*', code:true},
    text: {},
  },
  marks: {code: {}, link: {}},
})
function read(text, block = 'paragraph', mark) {
  const content = schema.text(text, mark && [schema.mark(mark)])
  const doc = schema.node('doc', null, schema.node(block, null, content))
  return typedCommand(doc.resolve(doc.content.size - 1))
}

test('all documented commands rank first, including heading levels and Chinese aliases', () => {
  const first = input => menuOptions(read(input), new Map())[0].key
  for (const [key, , , alias] of blockCommands) {
    assert.equal(first('/'+alias), key)
    assert.equal(first('、'+alias), key)
  }
  for (const input of ['/H1','/h','/bt','/标题']) assert.equal(first(input), 'h1')
  for (const input of ['/目录', '/ymml', '/yemianmulu']) assert.equal(first(input), 'toc')
  for (const input of ['/swdt','/naotu','/brainmap','/导图']) assert.equal(first(input), 'mindmap')
  assert.equal(first('/yanshi'), 'present')
  assert.equal(first('/待办'), 'task')
  assert.deepEqual(menuOptions(read('/'), new Map()).slice(0, 7).map(o => o.key),
    ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
})

test('typing punctuation, URLs and code does not bring up commands', () => {
  for (const s of ['苹果、梨', 'https://example.com/h1', '/tmp/test', '一半/一半', '[[已关闭]]']) {
    assert.equal(read(s), undefined)
  }
  assert.equal(read('/h1', 'codeBlock'), undefined)
  assert.equal(read('/h1', 'paragraph', 'code'), undefined)
  assert.equal(read('【【引用', 'paragraph', 'link'), undefined)
  assert.deepEqual(read('文字 /h3'), {kind: 'slash', start: 4, query: 'h3'})
})

test('page references match the end of a long paragraph and omit recycled pages', () => {
  const prefix = '长文'.repeat(200)
  const pages = new Map([
    ['parent', {id: 'parent', title: '笔记'}],
    ['a', {id: 'a', parentId:'parent', title: 'NAS 配置'}],
    ['trash', {id: 'trash', title:'Nas 配置', deletedAt:'2026-01-01'}],
  ])
  for (const trigger of ['[[','【【']) {
    const command = read(prefix+trigger+'nas')
    assert.deepEqual(command, {kind:'reference', start:prefix.length + 1, query:'nas'})
    assert.deepEqual(menuOptions(command,pages), [{key:'a', label:'NAS 配置', hint:'笔记', sign:'page'}])
  }
})

test('中英文双圆括号搜索段落，插入摘录链接，跳过代码和已有链接', () => {
  for (const trigger of ['((', '（（']) {
    const menu = read('参见' + trigger + '备份')
    assert.deepEqual(menu,{kind:'blockReference',start:3,query:'备份'})
    assert.deepEqual(menuOptions(menu,new Map(),[{pageId:'p',blockId:'b',text:'每日\n备份',title:'NAS'}]),
      [{key:'/p/p#b-b',label:'每日 备份',sign:'page',hint:'NAS'}])
    assert.equal(read(trigger + '备份)', 'paragraph'),undefined)
    assert.equal(read(trigger + '备份', 'codeBlock'),undefined)
    assert.equal(read(trigger + '备份', 'paragraph','link'),undefined)
  }
})

test('只读嵌入只匹配独立段落末尾的双花括号',()=>{
  for (const prefix of ['{{','｛｛']) {
    const query=read(prefix+'巡检')
    assert.deepEqual(query,{kind:'embed',start:1,query:'巡检'})
    assert.equal(menuOptions(query,new Map(),[{pageId:'page',blockId:'id',text:'私有摘录',title:'检查'}])[0].key,'/p/page#b-id')
    assert.equal(read('原文'+prefix+'巡检'),undefined)
    assert.equal(read(prefix+'巡检}}'),undefined)
    assert.equal(read(prefix+'巡检','codeBlock'),undefined)
    assert.equal(read(prefix+'巡检','paragraph','link'),undefined)
  }
})

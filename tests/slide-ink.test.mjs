import { test } from 'node:test'
import assert from 'node:assert/strict'
import { editInk, emptyInk, eraseInk, inkPoint } from '../web/slideInkModel.ts'

const sheet = {left:100,top:-800,width:400,height:2000}
const line = {color:'red',points:[[1000,2000],[9000,2000]]}
const dot = {color:'blue',points:[[5000,6000]]}

test('演示笔迹以页面为基准，页面滚动及缩放后能命中同一点',()=>{
  assert.deepEqual(inkPoint(300,400,sheet), dot.points[0])
  assert.deepEqual(inkPoint(400,600,{left:0,top:0,width:800,height:1000}),dot.points[0])
})

test('按笔划擦除，线段中部与单点都按屏幕像素判定',()=>{
  const pair = [line,dot]
  assert.deepEqual(eraseInk(pair,[5000,2040],sheet),[dot])
  assert.equal(eraseInk(pair,[5000,2060],sheet),pair)
  assert.deepEqual(eraseInk(pair,[5200,6000],sheet),[line])
  assert.equal(eraseInk(pair,[5300,6000],sheet),pair)
  assert.equal(eraseInk(pair,[9400,2000],sheet),pair)
  assert.deepEqual(eraseInk(pair,[5000,3000],sheet,[5000,1000]),[dot])
})

test('演示标注的清空和整笔擦除均可撤销与重做，新笔迹只替换当前画板的重做历史',()=>{
  const page = editInk(editInk(emptyInk,[line]), [line,dot])
  const board = editInk(emptyInk,[dot])
  const erased = editInk(page,eraseInk(page.present,[5000,2000],sheet))
  const blank = editInk(erased,'clear')
  const previous = editInk(blank,'undo')
  assert.deepEqual(previous.present,[dot])
  assert.deepEqual(editInk(previous,'redo'),blank)
  assert.deepEqual(editInk(previous,'undo').present,[line,dot])
  assert.deepEqual(editInk(previous,[dot,line]).future,[])
  assert.deepEqual(board.present,[dot])
  assert.equal(editInk(blank,'clear'),blank)
  assert.equal(editInk(emptyInk,'undo'),emptyInk)
  assert.equal(editInk(emptyInk,'redo'),emptyInk)
})

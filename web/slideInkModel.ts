// Coordinates are relative to the slide (or board), never to the viewport.
export const extent = 10000
export type Point = [number, number]
export type Stroke = {color: string, points: Point[]}
export type InkHistory = {past: Stroke[][], present: Stroke[], future: Stroke[][]}
export const emptyInk: InkHistory = {past: [], present: [], future: []}

export function editInk(history: InkHistory, edit: Stroke[] | 'clear' | 'undo' | 'redo'): InkHistory {
  const {past, present, future} = history
  if (edit === 'undo') return past.length
    ? {past: past.slice(0, -1), present: past.at(-1)!, future: [...future, present]} : history
  if (edit === 'redo') return future.length
    ? {past: [...past, present], present: future.at(-1)!, future: future.slice(0, -1)} : history
  if (edit === present || (edit === 'clear' && !present.length)) return history
  // Keep references to intact strokes, with one undo step per gesture.
  return {past: [...past.slice(-59), present], present: edit === 'clear' ? [] : edit, future: []}
}

type Bounds = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>
export function inkPoint(x:number, y:number, box: Bounds): Point {
  return [Math.round((x - box.left) * extent / box.width), Math.round((y - box.top) * extent / box.height)]
}

// Measure in CSS pixels so a narrow or very tall slide keeps a round eraser.
function hits({points}:Stroke, x:number, y:number, box:Bounds) {
  return points.some(([px,py], i) => {
    const [qx,qy] = points[i-1] ?? points[i]
    const dx = (qx-px) * box.width / extent, dy = (qy-py) * box.height / extent
    const ax = (x-px) * box.width / extent, ay = (y-py) * box.height / extent
    const t = Math.max(0, Math.min(1, (ax*dx + ay*dy) / (dx*dx + dy*dy || 1)))
    return (ax-t*dx)**2 + (ay-t*dy)**2 <= 10**2
  })
}

export function eraseInk(strokes: Stroke[], point: Point, box: Bounds, from:Point = point): Stroke[] {
  // A fast swipe may cross a stroke between two pointer events.
  const dx = point[0]-from[0], dy = point[1]-from[1]
  const steps = Math.max(1, Math.ceil(Math.hypot(dx*box.width, dy*box.height) / (extent * 8)))
  const remaining = strokes.filter(stroke => {
    for (let i=1;i<=steps;i++) {
      if (hits(stroke, from[0]+dx*i/steps, from[1]+dy*i/steps, box)) return false
    }
    return true
  })
  return remaining.length === strokes.length ? strokes : remaining
}

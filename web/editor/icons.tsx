const lines: Record<string, string> = {
  plus: 'M12 5v14M5 12h14', chevron: 'm8 10 4 4 4-4', right: 'm9 6 6 6-6 6',
  undo: 'm9 6-5 5 5 5M5 11h8a6 6 0 0 1 6 6', redo: 'm15 6 5 5-5 5m4-5h-8a6 6 0 0 0-6 6',
  bold: 'M7 4h6a4 4 0 0 1 0 8H7Zm0 8h7a4 4 0 0 1 0 8H7Z', italic: 'M11 4h8M5 20h8M15 4 9 20',
  link: 'm10 14 4-4m-6 4-1 1a3 3 0 0 1-4-4l4-4a3 3 0 0 1 4 0m2 10a3 3 0 0 0 4 0l4-4a3 3 0 0 0-4-4l-1 1',
  list: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01',
  ordered: 'M10 6h11M10 12h11M10 18h11M3 5l2-1v5m-1 0h2M3 15a1.6 1.6 0 0 1 3 1l-3 3h3.5',
  task: 'M5 3.5h14q1.5 0 1.5 1.5v14q0 1.5-1.5 1.5H5q-1.5 0-1.5-1.5V5q0-1.5 1.5-1.5ZM7 12l3 3 7-7',
  code: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
  page: 'M6 3h8l5 5v13H6ZM14 3v5h5M9 12h7M9 16h5', rule: 'M3 12h18', outline: 'M4 5h16M8 10h12M8 15h12M4 20h16', panel: 'M3 4h18v16H3Zm12 0v16',
  poster: 'M5 3h14v18H5ZM8 7h8M12 7v6m-2 0h4m-6 4h8',
  image: 'M3 4h18v16H3ZM3 17l5-5 4 4 4-6 5 7M8 8h.01',
  table: 'M3 4h18v16H3Zm0 5h18M3 14h18M9 4v16',
  attach: 'm7 13 7-7a3 3 0 0 1 4 4l-9 9a5 5 0 0 1-7-7l9-9',
  up: 'M12 20V4m-7 7 7-7 7 7', down: 'M12 4v16m-7-7 7 7 7-7', close: 'm6 6 12 12M6 18 18 6',
  move: 'M8 21V3m-4 4 4-4 4 4m4-4v18m-4-4 4 4 4-4', grip: '',
  fold: 'm6 9 6 6 6-6', dots:'', quote: 'M5 7h6v6l-4 4M14 7h6v6l-4 4',
}
export function Icon({ name, size = 16 }: { name: string, size?: number }) {
  const dots = name === 'grip' ? [[9,5],[15,5],[9,12],[15,12],[9,19],[15,19]] : name === 'dots' ? [[4,12],[12,12],[20,12]] : []
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    {dots.map(([x,y]) => <circle key={x+'-'+y} cx={x} cy={y} r="1.4" fill="currentColor" stroke="none"/>)}
    {lines[name] && <path d={lines[name]}/>}
  </svg>
}

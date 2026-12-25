const paths: Record<string, string> = {
  present: 'M3 4h18v13H3zM12 17v4m-4 0h8M10 8l5 3-5 3z',
  share: 'M8 11l8-5M8 13l8 5M8 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM22 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM22 19a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  tasks: 'M3 6l2 2 4-5M3 16l2 2 4-5M12 6h9m-9 10h9',
  today: 'M6 5h12q2 0 2 2v12q0 2-2 2H6q-2 0-2-2V7q0-2 2-2ZM8 3v4m8-4v4M4 10h16m-8 3v5m-2.5-2.5h5',
  help: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9 9a3 3 0 1 1 4 2.8q-1 .4-1 1.8M12 17h.01',
  file: 'M5.5 3.5h13a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2ZM7.5 9.5h6M7.5 14.5h9',
  eye: 'M2 12Q12-3 22 12 12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  hidden: 'M3 3l18 18M9 5.5Q16 3 22 12l-3 4M6 7l-4 5q6 9 14 6.5M9 10a3.5 3.5 0 0 0 5 5',
  search: 'M15.5 15.5l5 5M17 10.5A6.5 6.5 0 1 1 4 10.5a6.5 6.5 0 0 1 13 0',
  plus: 'M12 5v14M5 12h14',
  tree: 'M3.5 5h17M3.5 12h17M3.5 19h17',
  branches: 'M14.3 5a2.3 2.3 0 1 1-4.6 0 2.3 2.3 0 0 1 4.6 0ZM6.3 18a2.3 2.3 0 1 1-4.6 0 2.3 2.3 0 0 1 4.6 0Zm16 0a2.3 2.3 0 1 1-4.6 0 2.3 2.3 0 0 1 4.6 0ZM5.2 16l5.6-9m2.4 0 5.6 9M6.3 18h11.4',
  pin: 'M8 3h8m-7 0v6l-4 4v2h14v-2l-4-4V3m-3 12v6',
  logout: 'M10 3H5q-2 0-2 2v14q0 2 2 2h5M9 12h12l-4-4m4 4-4 4',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 6.5V12l3.5 2',
  outline: 'M4 5h16M8 10h12M8 15h12M4 20h16',
  newPage: 'M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M9 15l1-4L19 2l3 3-9 9z',
  import: 'M4 15v4q0 2 2 2h12q2 0 2-2v-4M12 16V3m-5 5 5-5 5 5',
  exchange: 'M3 8h17l-4-4m5 12H4l4 4',
  move: 'M4 8V5q0-2 2-2h7M4 12v5q0 2 2 2h15m-5-5 5 5-5 4',
  up: 'm6 15 6-6 6 6',
  chev: 'm9 6 6 6-6 6',
  down: 'm6 9 6 6 6-6',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2',
  more: 'M4 12h.1M12 12h.1M20 12h.1',
  saved: 'M7 18H6a5 5 0 0 1-1-10 7 7 0 0 1 13.5 1 4.5 4.5 0 0 1-.5 9h-1M9 14l2 2 4-5',
  warning: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v6m0 3v.5',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7',
  settings: 'M4 6h8m4 0h4M4 12h2m4 0h10M4 18h10m4 0h2M12 3v6M6 9v6M14 15v6',
  close: 'm6 6 12 12M18 6 6 18',
  focus: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  width: 'M3 5v14M21 5v14M6 12h12m-9-3-3 3 3 3m6-6 3 3-3 3',
  circle: 'M19 12a7 7 0 1 1-7-7',
}

// Keep the same cover when a notebook is renamed or reordered.
const covers = ['#6caa50', '#5b99cc', '#db9c48', '#9682ca', '#52a99c']
export function PageIcon({ id, title, parent }: { id: string; title: string; parent: boolean }) {
  if (/^\p{Extended_Pictographic}/u.test(title)) return null
  if (!parent) return <Icon name="file" size={20} />
  return (
    <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill={covers[id.charCodeAt(0) % covers.length]}>
      <rect x="2" y="1" width="16" height="17" rx="3" />
      <rect x="3.5" y="2.5" width="13" height="13.5" rx="1.5" fill="white" />
      <rect x="2" y="4" width="13.5" height="15" rx="2" />
      <path d="M4 4h1.5v15H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2" fill="#000" opacity=".2" />
    </svg>
  )
}
export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={name === 'more' ? 3.1 : 1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  )
}

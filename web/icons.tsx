const paths: Record<string, string> = {
  book: 'M3 5.5c3.1-1.1 6.1-.7 9 1.1 2.9-1.8 5.9-2.2 9-1.1v13c-3.1-1.1-6.1-.7-9 1.1-2.9-1.8-5.9-2.2-9-1.1zM12 6.6v13',
  file: 'M6 3h8l4 4v14H6zM14 3v5h4M9 12h6M9 15h5',
  search: 'M15.5 15.5l5 5M17 10.5A6.5 6.5 0 1 1 4 10.5a6.5 6.5 0 0 1 13 0',
  plus: 'M12 5v14M5 12h14',
  tree: 'M3 4h18v16H3zM9 4v16',
  chev: 'm9 6 6 6-6 6',
  down: 'm6 9 6 6 6-6',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l3 2',
  more: 'M4 12h.1M12 12h.1M20 12h.1',
  check: 'm4.5 12.5 5 5 10-11',
  trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7',
  settings: 'M4 6h8m4 0h4M4 12h2m4 0h10M4 18h10m4 0h2M12 3v6M6 9v6M14 15v6',
  close: 'm6 6 12 12M18 6 6 18',
  focus: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
  width: 'M3 5v14M21 5v14M6 12h12m-9-3-3 3 3 3m6-6 3 3-3 3',
  circle: 'M19 12a7 7 0 1 1-7-7',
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

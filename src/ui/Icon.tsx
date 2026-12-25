const shapes = {
  apps: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M17.5 14v7m-3.5-3.5h7',
  library: 'M3 6h7l2 2h9v11H3z M3 11h18',
  capture: 'M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4',
  account: 'M4 5h4v14H4z M11 5h3v14h-3z M17 5l3 14',
  local: 'M3 4h18v13H3z M12 17v3 M8 20h8',
  transfers: 'M7 20V4m-4 4 4-4 4 4 M17 4v16m-4-4 4 4 4-4',
  remote: 'M7 18a5 5 0 0 1-.7-9.95 6.5 6.5 0 0 1 12.5 1.5A4.3 4.3 0 0 1 18 18Z',
  logout: 'M10 4H4v16h6 M9 12h12m-4-4 4 4-4 4',
  refresh: 'M20 10a8 8 0 0 0-13.7-3.7L4 9m0-5v5h5 M4 14a8 8 0 0 0 13.7 3.7L20 15m0 5v-5h-5',
  settings: 'M4 7h5m4 0h7 M4 17h10m4 0h2 M9 5h4v4H9z M14 15h4v4h-4z',
  import: 'M3 7V5a1 1 0 0 1 1-1h5l2 3h9l1 1v3 M3 7v12h8 M16 15l3-3 3 3m-3-3v8',
  mic: 'M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0z M5 11v1a7 7 0 0 0 14 0v-1 M12 19v3',
  check: 'M12 3 4 6v6q0 5 8 9 8-4 8-9V6Z M8.5 12l2.4 2.4 4.9-5',
  audio: 'M3 10v4 M7.5 6v12 M12 3v18 M16.5 8v8 M21 10v4',
  back: 'M20 12H4m6-6-6 6 6 6',
  forward: 'M4 12h16m-6-6 6 6-6 6',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM15.5 15.5 21 21',
  download: 'M12 3v12m-5-5 5 5 5-5 M4 16v4h16v-4',
  upload: 'M12 16V4m-5 5 5-5 5 5 M4 16v4h16v-4',
  empty: 'M3 6h7l2 2h9v11H3z M9 13h6',
  pause: 'M8 5v14M16 5v14',
  play: 'M6 4l13 8-13 8z',
  plus: 'M12 5v14M5 12h14',
  close: 'M6 6l12 12M18 6 6 18',
  person: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M4 21v-2c0-6 16-6 16 0v2',
  storage: 'M3 13l3-9h12l3 9v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z M3 13h18 M16 16.5h1',
}

export function Icon({ name, size = 17 }: { name: keyof typeof shapes; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={shapes[name]} />
    </svg>
  )
}

export function Empty({
  title,
  hint,
  icon = 'empty',
}: {
  title: string
  hint?: string
  icon?: keyof typeof shapes
}) {
  return (
    <div className="empty">
      <span>
        <Icon name={icon} size={25} />
      </span>
      <b>{title}</b>
      {hint && <small>{hint}</small>}
    </div>
  )
}

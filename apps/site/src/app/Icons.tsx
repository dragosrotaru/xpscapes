const paths = {
  enter: 'M5 3.5v17l15-8.5z',
  mix: 'M4 5h7m4 0h5M4 12h2m4 0h10M4 19h10m4 0h2M13 3v4M8 10v4m8 3v4',
  folder: 'M2 19V6a1 1 0 011-1h6l2 2h9a1 1 0 011 1v2M2 19l3-8h17l-3 8z',
  next: 'M3 12h17m-7-7 7 7-7 7',
  launch: 'M5 19 19 5M6 5h13v13',
  down: 'M12 3v17m-7-7 7 7 7-7',
  close: 'M5 5l14 14M5 19 19 5',
  menu: 'M2 8h20M2 16h20',
  key: 'M13 5a5.7 5.7 0 1 1 1.4 9L11 17H8v3H3v-4l7.8-7.8A6 6 0 0113 5zM17 8h.3',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  bars: 'M2 10v4m4-9v14m4-17v20m4-15v10m4-12v14m4-10v6',
  pause: 'M8 5v14m8-14v14',
  copy: 'M8 8h12v13H8zM15 5V3H3v12h2',
  tick: 'M3 12l6 6L21 5',
  expand: 'M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6',
  back: 'M21 12H4m7-7-7 7 7 7',
}
export function Icon({ name, size = 20 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={name === 'enter' ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={name === 'pause' ? 3 : 1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  )
}

export function Star() {
  return (
    <svg aria-hidden="true" width="22" height="22" viewBox="0 0 40 40" fill="currentColor">
      <path d="M20 0C22 16 24 18 40 20C24 22 22 24 20 40C18 24 16 22 0 20C16 18 18 16 20 0Z" />
    </svg>
  )
}

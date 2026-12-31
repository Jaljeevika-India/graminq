/** Line icons for the side menu, the top bar and the sign-in page: 24 × 24, drawn in the text colour. */
const ICONS = {
  map: <><path d="M9 4 3.5 6.3v13.2L9 17.2l6 2.5 5.5-2.3V4.2L15 6.5 9 4Z" /><path d="M9 4v13.2M15 6.5v13.2" /></>,
  clipboard: <><rect x="5" y="4.5" width="14" height="16.5" rx="2" /><path d="M9 4.5V3h6v1.5M8.6 12.6l2.2 2.2 4.6-4.6" /></>,
  table: <><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M3.5 9.5h17M3.5 14.5h17M9.5 9.5v10" /></>,
  target: <><circle cx="12" cy="12" r="8.5" /><circle cx="12" cy="12" r="4.5" /><circle cx="12" cy="12" r=".8" fill="currentColor" /></>,
  clusters: <><circle cx="6" cy="7" r="2.5" /><circle cx="18" cy="8" r="2.5" /><circle cx="11" cy="17.5" r="2.5" /><path d="M8.5 7.2l7 .6M7.2 9.3l2.7 6M16.6 10.1l-4 5.4" /></>,
  zap: <path d="M13 2.5 4.5 13.5H11l-1 8 8.5-11H12l1-8Z" />,
  dashboard: <><rect x="3.5" y="3.5" width="7.5" height="9" rx="1.6" /><rect x="13" y="3.5" width="7.5" height="5.5" rx="1.6" /><rect x="13" y="11" width="7.5" height="9.5" rx="1.6" /><rect x="3.5" y="14.5" width="7.5" height="6" rx="1.6" /></>,
  chart: <><path d="M4 20.5h16M7 20.5v-7M12 20.5V5M17 20.5v-10" /></>,
  download: <path d="M12 3.5v11M7.5 10l4.5 4.5 4.5-4.5M4.5 16.5v2a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2" />,
  upload: <path d="M12 15V4M7.5 8.5 12 4l4.5 4.5M4.5 16.5v2a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2" />,
  layers: <><path d="m12 3.5 8.5 4.5-8.5 4.5L3.5 8 12 3.5Z" /><path d="m3.5 12 8.5 4.5 8.5-4.5M3.5 16l8.5 4.5 8.5-4.5" /></>,
  sliders: <><path d="M4 7h10M18 7h2M4 17h4M12 17h8" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="17" r="2" /></>,
  logout: <path d="M14.5 4.5h3a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2h-3M10 16.5 5.5 12 10 7.5M5.5 12H15" />,
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  collapse: <><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M9.5 4.5v15M15.5 10l-2 2 2 2" /></>,
  expand: <><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M9.5 4.5v15M13.5 10l2 2-2 2" /></>,
  globe: <><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c2.4 2.3 3.6 5.2 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.2-3.6-8.5S9.6 5.8 12 3.5Z" /></>,
  file: <><path d="M14 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5l-5-5Z" /><path d="M14 3.5v5h5M8.5 13h7M8.5 16.5h5" /></>,
  landmark: <path d="M3.5 9.5 12 4l8.5 5.5M5.5 10.5v7M9.5 10.5v7M14.5 10.5v7M18.5 10.5v7M3.5 20.5h17" />,
  heart: <path d="M12 19.5s-7.5-4.4-7.5-9.6A4 4 0 0 1 12 7.6a4 4 0 0 1 7.5 2.3c0 5.2-7.5 9.6-7.5 9.6Z" />,
  sprout: <path d="M12 20.5V11m0 0c0-3.6-2.6-6-6.5-6 0 3.8 2.6 6 6.5 6Zm0 2.5c0-3.3 2.4-5.5 6-5.5 0 3.4-2.4 5.5-6 5.5Z" />,
  flask: <path d="M9.5 3.5h5m-4 0v5.2L5 18a1.8 1.8 0 0 0 1.6 2.6h10.8A1.8 1.8 0 0 0 19 18l-5.5-9.3V3.5M7.6 14h8.8" />,
  drop: <path d="M12 3.5s6 6.4 6 10.6a6 6 0 0 1-12 0C6 9.9 12 3.5 12 3.5Z" />,
  check: <path d="M20 6 9 17l-5-5" />,
  shield: <path d="M12 3s7 3 7 9c0 5.5-7 9-7 9s-7-3.5-7-9c0-6 7-9 7-9Z" />,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 8.5h.01M11 11.5h2v5h-2" /></>,
  sparkles: <><path d="m12 3 1.9 4.8L18.7 9.7l-4.8 1.9L12 16.4l-1.9-4.8-4.8-1.9 4.8-1.9L12 3Z" /><path d="m19 15 .9 2.2L22.1 18l-2.2.9-.9 2.2-.9-2.2L15.9 18l2.2-.9.9-2.2Z" /></>,
  route: <><circle cx="6" cy="19" r="2.5" /><circle cx="18" cy="5" r="2.5" /><path d="M12 19h4.5a3.5 3.5 0 0 0 0-7h-9a3.5 3.5 0 0 1 0-7H12" /></>,
  user: <><circle cx="12" cy="7.5" r="4" /><path d="M5.5 20.5a6.5 6.5 0 0 1 13 0" /></>,
  eye: <><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></>,
  eyeOff: <><path d="M9.9 4.2A10.5 10.5 0 0 1 12 4c6.4 0 10 8 10 8a18.5 18.5 0 0 1-4.2 5.3M1.5 1.5l21 21M9.9 9.9a3 3 0 0 0 4.2 4.2M2 12s3.6 7 10 7a9.7 9.7 0 0 0 5-.8" /></>,
  x: <path d="M18 6 6 18M6 6l12 12" />,
  database: <><ellipse cx="12" cy="5" rx="9" ry="3" /><path d="M3 5v6c0 1.7 4 3 9 3s9-1.3 9-3V5M3 11v6c0 1.7 4 3 9 3s9-1.3 9-3v-6" /></>,
};

export type IconName = keyof typeof ICONS;

export default function Icon({ name, size = 20, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
         strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {ICONS[name] ?? null}
    </svg>
  );
}

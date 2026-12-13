// Ícones de traço simples, desenhados para o app (24×24, herdam a cor do texto).

const paths = {
  mic: 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z M5 11a7 7 0 0 0 14 0 M12 18v3',
  micOff:
    'M15 9.3V6a3 3 0 0 0-5.6-1.5 M9 9v3a3 3 0 0 0 5.1 2.1 M5 11a7 7 0 0 0 11.4 5.4 M19 11a7 7 0 0 1-.7 3 M12 18v3 M3 3l18 18',
  cam: 'M3 7.5A1.5 1.5 0 0 1 4.5 6h10A1.5 1.5 0 0 1 16 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 3 16.5Z M16 10.5l5-3v9l-5-3',
  camOff:
    'M3 7.5A1.5 1.5 0 0 1 4.5 6H6 M10 6h4.5A1.5 1.5 0 0 1 16 7.5V12 M16 16.5a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 3 16.5V9 M16 10.5l5-3v9l-3-1.8 M3 3l18 18',
  speaker: 'M4 9.5h3.5L12 5.5v13l-4.5-4H4Z M15.5 9a4 4 0 0 1 0 6 M18 6.5a7.5 7.5 0 0 1 0 11',
  settings:
    'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z M19.4 13.5l1.6 1.2-2 3.4-1.9-.7a7.6 7.6 0 0 1-2 1.2l-.3 2h-3.9l-.3-2a7.6 7.6 0 0 1-2-1.2l-1.9.7-2-3.4 1.6-1.2a7.4 7.4 0 0 1 0-3L2.7 9.3l2-3.4 1.9.7a7.6 7.6 0 0 1 2-1.2l.3-2h3.9l.3 2a7.6 7.6 0 0 1 2 1.2l1.9-.7 2 3.4-1.6 1.2a7.4 7.4 0 0 1 0 3Z',
  help: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z M9.5 9.5a2.5 2.5 0 1 1 3.4 2.3c-.6.3-.9.8-.9 1.4v.3 M12 16.5v.5',
  leave: 'M3.5 14.5c4.7-4.2 12.3-4.2 17 0l-2 2.5-3-1.2v-2.4a12 12 0 0 0-7 0v2.4l-3 1.2Z',
  captions: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h15A1.5 1.5 0 0 1 21 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5Z M10.5 10.2a2.2 2.2 0 1 0 0 3.6 M17 10.2a2.2 2.2 0 1 0 0 3.6',
  back: 'M15 5l-7 7 7 7',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z M4.5 20a7.5 7.5 0 0 1 15 0',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  copy: 'M9 9h10.5v10.5H9Z M15 9V4.5H4.5V15H9',
  plug: 'M9 3.5V8 M15 3.5V8 M6.5 8h11v3a5.5 5.5 0 0 1-11 0Z M12 16.5v4',
  close: 'M6 6l12 12 M18 6L6 18',
  refresh: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3 M19.5 4.5v4h-4',
  terminal: 'M3.5 6A1.5 1.5 0 0 1 5 4.5h14A1.5 1.5 0 0 1 20.5 6v12a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 18Z M7.5 9.5l3 2.5-3 2.5 M12.5 15h4',
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

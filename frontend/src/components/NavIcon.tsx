const shapes = {
  overview: <path d="M3 3v16a2 2 0 0 0 2 2h16M8 16v-3M13 16V9M18 16V5" />,
  bills: (
    <>
      <path d="m4 3 2 1 2-1 2 1 2-1 2 1 2-1 2 1 2-1v18l-2-1-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z" />
      <path d="M8 9h8M8 13h8M8 17h4" />
    </>
  ),
  history: (
    <>
      <path d="M10 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h7l5 5v2M13 3v5h5" />
      <circle cx="17" cy="17" r="5" />
      <path d="M17 14.5V17l1.5 1" />
    </>
  ),
};

export function NavIcon({ name }: { name: keyof typeof shapes }) {
  return (
    <span className="nav-icon" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {shapes[name]}
      </svg>
    </span>
  );
}

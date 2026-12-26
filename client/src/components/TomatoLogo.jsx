export default function TomatoLogo({ size = 36 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      role="img"
      aria-label="Tomato Live"
      className="tomato-logo"
    >
      <path
        d="M24 12.5c9.2 0 16.6 6.5 16.6 14.9C40.6 36 33.2 42.6 24 42.6S7.4 36 7.4 27.4C7.4 19 14.8 12.5 24 12.5Z"
        fill="#e63b2e"
      />
      <path
        d="M24 12.5c9.2 0 16.6 6.5 16.6 14.9 0 1.2-.2 2.4-.5 3.5-2.8-8.7-8.9-13.6-16.1-13.6s-13.3 4.9-16.1 13.6c-.3-1.1-.5-2.3-.5-3.5C7.4 19 14.8 12.5 24 12.5Z"
        fill="#ff7057"
        opacity="0.55"
      />
      <path
        d="M24 13.8c-1.4-3.1-3.9-4.9-7.1-5.5.9 1.9 1.5 3.8 1.4 5.5-2.2-1-4.6-.9-7 .2 2.2 1.3 4.1 3 5.4 5.2 2.4-1 4.9-1.4 7.3-1.2 2.4-.2 4.9.2 7.3 1.2 1.3-2.2 3.2-3.9 5.4-5.2-2.4-1.1-4.8-1.2-7-.2-.1-1.7.5-3.6 1.4-5.5-3.2.6-5.7 2.4-7.1 5.5Z"
        fill="#2f9e5b"
      />
      <path
        d="M24 13.8c0-4 1.7-7 4.7-9-1 3-1.2 5.7-1 8.4"
        fill="none"
        stroke="#1f7a44"
        strokeWidth="2.3"
        strokeLinecap="round"
      />
      <ellipse cx="17" cy="24.5" rx="3.8" ry="2.2" fill="#fff" opacity="0.32" transform="rotate(-28 17 24.5)" />
    </svg>
  );
}

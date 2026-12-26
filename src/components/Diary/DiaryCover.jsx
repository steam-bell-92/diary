import './DiaryCover.css';

export default function DiaryCover({
  coverTheme = 'walnut',
  isFocused = false,
  isOpening = false,
  isClosing = false,
  onOpenClick,
}) {
  return (
    <div
      className={`qp-cover-stage ${isFocused ? 'is-focused' : ''} ${
        isOpening ? 'is-opening' : ''
      } ${isClosing ? 'is-closing' : ''}`}
    >
      <button
        type="button"
        className={`qp-diary-cover theme-${coverTheme}`}
        onClick={onOpenClick}
        disabled={isOpening || isClosing}
        aria-label="Open The Quiet Pages diary"
      >
        {/* Realistic page stack thickness underneath */}
        <span className="qp-cover-pages-edge" aria-hidden="true" />

        {/* Inner parchment page revealed as the front cover swings open */}
        <span className="qp-cover-revealed-page" aria-hidden="true">
          <span className="qp-revealed-ruled" />
          <span className="qp-revealed-caption">The Quiet Pages</span>
        </span>

        {/* Leather spine with raised binding bands (anchored pivot) */}
        <span className="qp-cover-spine" aria-hidden="true">
          <span className="qp-spine-band" />
          <span className="qp-spine-band" />
          <span className="qp-spine-band" />
          <span className="qp-spine-band" />
        </span>

        {/* Silk bookmark ribbon */}
        <span className="qp-cover-ribbon" aria-hidden="true" />

        {/* 3D Rotating Front Cover Leaf */}
        <span className="qp-cover-front-leaf" aria-hidden="true">
          {/* Outer leather board */}
          <span className="qp-cover-front">
            <span className="qp-cover-grain" />
            <span className="qp-cover-border">
              <svg className="qp-corner qp-corner-tl" viewBox="0 0 48 48">
                <path
                  d="M4 44 L4 10 Q4 4 10 4 L44 4 M10 34 Q10 10 34 10"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                />
                <circle cx="14" cy="14" r="2.2" fill="currentColor" />
              </svg>
              <svg className="qp-corner qp-corner-tr" viewBox="0 0 48 48">
                <path
                  d="M4 44 L4 10 Q4 4 10 4 L44 4 M10 34 Q10 10 34 10"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                />
                <circle cx="14" cy="14" r="2.2" fill="currentColor" />
              </svg>
              <svg className="qp-corner qp-corner-bl" viewBox="0 0 48 48">
                <path
                  d="M4 44 L4 10 Q4 4 10 4 L44 4 M10 34 Q10 10 34 10"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                />
                <circle cx="14" cy="14" r="2.2" fill="currentColor" />
              </svg>
              <svg className="qp-corner qp-corner-br" viewBox="0 0 48 48">
                <path
                  d="M4 44 L4 10 Q4 4 10 4 L44 4 M10 34 Q10 10 34 10"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                />
                <circle cx="14" cy="14" r="2.2" fill="currentColor" />
              </svg>

              <div className="qp-cover-emblem">
                <svg className="qp-emblem-svg" viewBox="0 0 140 140">
                  <circle
                    cx="70"
                    cy="70"
                    r="52"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.1"
                    strokeDasharray="3 3"
                  />
                  <circle
                    cx="70"
                    cy="70"
                    r="44"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.3"
                  />
                  <path
                    d="M70 28 C74 44, 74 96, 70 112"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.2"
                  />
                  <path
                    d="M70 48 C58 44, 52 36, 56 30 C64 34, 68 40, 70 48 Z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.1"
                  />
                  <path
                    d="M70 48 C82 44, 88 36, 84 30 C76 34, 72 40, 70 48 Z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.1"
                  />
                  <path
                    d="M70 68 C54 64, 46 56, 48 48 C58 52, 66 58, 70 68 Z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.1"
                  />
                  <path
                    d="M70 68 C86 64, 94 56, 92 48 C82 52, 74 58, 70 68 Z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.1"
                  />
                  <path
                    d="M70 88 C57 84, 50 78, 52 71 C60 74, 66 80, 70 88 Z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.1"
                  />
                  <path
                    d="M70 88 C83 84, 90 78, 88 71 C80 74, 74 80, 70 88 Z"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.1"
                  />
                  <circle cx="70" cy="22" r="2.2" fill="currentColor" />
                  <circle cx="70" cy="118" r="2.2" fill="currentColor" />
                </svg>
                <span className="qp-cover-inscription">The Quiet Pages</span>
              </div>

              <span className="qp-cover-hint">Click to unseal</span>
            </span>
          </span>

          {/* Inner endpaper visible as the cover swings open */}
          <span className="qp-cover-inner-endpaper">
            <span className="qp-endpaper-frame">
              <span>Ex Libris</span>
            </span>
          </span>
        </span>
      </button>
    </div>
  );
}

import { forwardRef } from 'react';
import { Bookmark, Trash2, Flower2, ChevronLeft, ChevronRight } from 'lucide-react';
import { BOTANICAL_ACCENTS, formatDisplayDate } from '../../services/diaryStorage';
import './DiaryPage.css';

function BotanicalIllustration({ type }) {
  if (!type || type === 'none') return null;

  if (type === 'lavender') {
    return (
      <svg className="qp-page-botanical" viewBox="0 0 64 64" aria-hidden="true">
        <path d="M32 58 C32 42, 33 24, 32 10" stroke="#6f6359" strokeWidth="1.2" fill="none" />
        <ellipse cx="28" cy="18" rx="3" ry="4.5" fill="#a58c83" opacity="0.72" transform="rotate(-18 28 18)" />
        <ellipse cx="36" cy="20" rx="3" ry="4.5" fill="#a58c83" opacity="0.68" transform="rotate(18 36 20)" />
        <ellipse cx="27" cy="27" rx="3.2" ry="4.5" fill="#9b7f76" opacity="0.65" transform="rotate(-20 27 27)" />
        <ellipse cx="37" cy="29" rx="3.2" ry="4.5" fill="#9b7f76" opacity="0.62" transform="rotate(20 37 29)" />
        <ellipse cx="32" cy="12" rx="2.6" ry="4" fill="#a58c83" opacity="0.75" />
      </svg>
    );
  }

  if (type === 'rose') {
    return (
      <svg className="qp-page-botanical" viewBox="0 0 64 64" aria-hidden="true">
        <path d="M32 56 C32 44, 34 36, 32 28" stroke="#5f6b56" strokeWidth="1.2" fill="none" />
        <path d="M32 42 C24 38, 20 34, 22 30 C27 32, 30 36, 32 42 Z" fill="#5f6b56" opacity="0.55" />
        <circle cx="32" cy="22" r="9" fill="#a58c83" opacity="0.35" />
        <path
          d="M32 15 C37 15, 39 20, 35 24 C31 27, 26 24, 27 19 C28 16, 33 16, 33 20"
          fill="none"
          stroke="#8c6960"
          strokeWidth="1.3"
        />
      </svg>
    );
  }

  if (type === 'ginkgo') {
    return (
      <svg className="qp-page-botanical" viewBox="0 0 64 64" aria-hidden="true">
        <path d="M32 56 L32 34" stroke="#8b7355" strokeWidth="1.2" fill="none" />
        <path
          d="M32 34 C18 30, 14 18, 20 12 C25 14, 29 18, 32 22 C35 18, 39 14, 44 12 C50 18, 46 30, 32 34 Z"
          fill="#b18a50"
          opacity="0.38"
          stroke="#8b6a3b"
          strokeWidth="1"
        />
      </svg>
    );
  }

  // Default: fern
  return (
    <svg className="qp-page-botanical" viewBox="0 0 64 64" aria-hidden="true">
      <path d="M24 56 C26 40, 30 24, 42 10" stroke="#536350" strokeWidth="1.2" fill="none" />
      <path d="M27 44 C20 42, 16 38, 17 35 C22 36, 25 39, 27 44 Z" fill="#536350" opacity="0.55" />
      <path d="M29 36 C36 35, 41 32, 41 29 C36 29, 32 32, 29 36 Z" fill="#536350" opacity="0.55" />
      <path d="M32 28 C25 26, 22 23, 23 20 C27 21, 30 24, 32 28 Z" fill="#536350" opacity="0.52" />
      <path d="M35 21 C41 20, 45 17, 45 15 C40 15, 37 17, 35 21 Z" fill="#536350" opacity="0.5" />
    </svg>
  );
}

/**
 * Stops pointer/mouse/touch events from bubbling up to HTMLFlipBook
 * so editing text or clicking controls never causes accidental page flips.
 */
function stopFlipPropagation(e) {
  e.stopPropagation();
}

const DiaryPage = forwardRef(function DiaryPage(
  {
    entry,
    pageNumber,
    side = 'right', // 'left' | 'right' | 'single'
    canFlipPrev,
    canFlipNext,
    onUpdate,
    onToggleBookmark,
    onRequestDelete,
    onFlipPrev,
    onFlipNext,
  },
  ref
) {
  const cycleBotanical = (e) => {
    e.stopPropagation();
    const currentIdx = BOTANICAL_ACCENTS.indexOf(entry.botanicalAccent || 'fern');
    const nextAccent = BOTANICAL_ACCENTS[(currentIdx + 1) % BOTANICAL_ACCENTS.length];
    onUpdate(entry.id, { botanicalAccent: nextAccent });
  };

  const handlePageMarginClick = (e) => {
    // Only flip if user clicked the outer page margin itself, not an interactive child
    if (e.target.closest('input, textarea, button, label')) return;
    if (side === 'left' && canFlipPrev) {
      onFlipPrev?.();
    } else if (side === 'right' && canFlipNext) {
      onFlipNext?.();
    }
  };

  return (
    <article
      ref={ref}
      className={`qp-page side-${side}`}
      onClick={handlePageMarginClick}
      aria-label={`Diary page ${pageNumber}, ${formatDisplayDate(entry.entryDate)}`}
    >
      <div className="qp-page-paper-texture" aria-hidden="true" />
      <div className="qp-page-spine-shadow" aria-hidden="true" />

      <div className="qp-page-inner">
        {/* Top metadata row: date + discreet page actions */}
        <header
          className="qp-page-header"
          onMouseDown={stopFlipPropagation}
          onTouchStart={stopFlipPropagation}
          onPointerDown={stopFlipPropagation}
        >
          <time className="qp-page-date" dateTime={entry.entryDate}>
            {formatDisplayDate(entry.entryDate)}
          </time>

          <div className="qp-page-actions">
            <button
              type="button"
              className="qp-page-icon-btn"
              onClick={cycleBotanical}
              title="Change pressed flower"
              aria-label={`Change pressed botanical illustration (currently ${
                entry.botanicalAccent || 'fern'
              })`}
            >
              <Flower2 size={15} aria-hidden="true" />
            </button>

            <button
              type="button"
              className={`qp-page-icon-btn ${entry.isBookmarked ? 'is-bookmarked' : ''}`}
              onClick={(e) => {
                e.stopPropagation();
                onToggleBookmark(entry.id);
              }}
              aria-pressed={Boolean(entry.isBookmarked)}
              aria-label={entry.isBookmarked ? 'Remove bookmark' : 'Bookmark this entry'}
            >
              <Bookmark
                size={15}
                fill={entry.isBookmarked ? 'currentColor' : 'none'}
                aria-hidden="true"
              />
            </button>

            <button
              type="button"
              className="qp-page-icon-btn is-danger"
              onClick={(e) => {
                e.stopPropagation();
                onRequestDelete(entry);
              }}
              aria-label="Delete this entry"
            >
              <Trash2 size={15} aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* Optional Entry Title */}
        <div
          className="qp-page-title-row"
          onMouseDownCapture={stopFlipPropagation}
          onTouchStartCapture={stopFlipPropagation}
          onMouseDown={stopFlipPropagation}
          onTouchStart={stopFlipPropagation}
          onPointerDown={stopFlipPropagation}
        >
          <label htmlFor={`entry-title-${entry.id}`} className="visually-hidden">
            Entry title
          </label>
          <input
            id={`entry-title-${entry.id}`}
            type="text"
            className="qp-page-title-input"
            value={entry.title}
            placeholder="An untitled remembrance…"
            onChange={(e) => onUpdate(entry.id, { title: e.target.value })}
            maxLength={120}
          />
          <BotanicalIllustration type={entry.botanicalAccent} />
        </div>

        {/* Handwritten Entry Body */}
        <div
          className="qp-page-body-wrap"
          onMouseDownCapture={stopFlipPropagation}
          onTouchStartCapture={stopFlipPropagation}
          onMouseDown={stopFlipPropagation}
          onTouchStart={stopFlipPropagation}
          onPointerDown={stopFlipPropagation}
          onWheel={stopFlipPropagation}
        >
          <label htmlFor={`entry-body-${entry.id}`} className="visually-hidden">
            Diary entry text
          </label>
          <textarea
            id={`entry-body-${entry.id}`}
            className="qp-page-textarea"
            value={entry.content}
            placeholder="Begin writing here… the ink waits patiently."
            onChange={(e) => onUpdate(entry.id, { content: e.target.value })}
          />
        </div>

        {/* Footer: page number + accessible turn-page controls */}
        <footer
          className="qp-page-footer"
          onMouseDown={stopFlipPropagation}
          onTouchStart={stopFlipPropagation}
          onPointerDown={stopFlipPropagation}
        >
          <div className="qp-page-turn-slot">
            {(side === 'left' || side === 'single') && canFlipPrev && (
              <button
                type="button"
                className="qp-turn-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onFlipPrev?.();
                }}
                aria-label="Turn to previous page"
              >
                <ChevronLeft size={15} aria-hidden="true" />
                <span>Prev</span>
              </button>
            )}
          </div>

          <span className="qp-page-number">— {pageNumber} —</span>

          <div className="qp-page-turn-slot is-end">
            {(side === 'right' || side === 'single') && canFlipNext && (
              <button
                type="button"
                className="qp-turn-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onFlipNext?.();
                }}
                aria-label="Turn to next page"
              >
                <span>Next</span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            )}
          </div>
        </footer>
      </div>
    </article>
  );
});

export default DiaryPage;

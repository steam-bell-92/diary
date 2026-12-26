import { useMemo, useState, useId } from 'react';
import { Bookmark, Calendar as CalendarIcon, Search, X, ChevronLeft, ChevronRight } from 'lucide-react';
import { formatDisplayDate } from '../../services/diaryStorage';
import Calendar from './Calendar';
import './EntryNavigation.css';

export default function EntryNavigation({
  isOpen,
  entries,
  currentPageIndex,
  onClose,
  onSelectPage,
  onCreateForDate,
  onPrevEntry,
  onNextEntry,
}) {
  const [query, setQuery] = useState('');
  const [activeTab, setActiveTab] = useState('all'); // 'all' | 'bookmarks' | 'calendar'
  const searchId = useId();

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => {
        if (activeTab === 'bookmarks' && !entry.isBookmarked) return false;
        if (!q) return true;
        return (
          (entry.title || '').toLowerCase().includes(q) ||
          (entry.content || '').toLowerCase().includes(q) ||
          entry.entryDate.includes(q)
        );
      })
      .reverse(); // Show most recent first in the index
  }, [activeTab, entries, query]);

  if (!isOpen) return null;

  return (
    <div className="qp-nav-backdrop" onClick={onClose}>
      <aside
        className="qp-nav-drawer"
        aria-label="Index and Remembrances"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="qp-nav-header">
          <div>
            <h2 className="qp-nav-title">Index &amp; Remembrances</h2>
            <p className="qp-nav-subtitle">
              {entries.length} {entries.length === 1 ? 'page' : 'pages'} preserved
            </p>
          </div>
          <button
            type="button"
            className="qp-nav-close"
            onClick={onClose}
            aria-label="Close index"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>

        {/* Quick Prev / Next entry controls */}
        <div className="qp-nav-step-row">
          <button
            type="button"
            className="qp-nav-step-btn"
            onClick={onPrevEntry}
            disabled={currentPageIndex <= 0}
          >
            <ChevronLeft size={15} aria-hidden="true" />
            <span>Previous Entry</span>
          </button>
          <button
            type="button"
            className="qp-nav-step-btn"
            onClick={onNextEntry}
            disabled={currentPageIndex >= entries.length - 1}
          >
            <span>Next Entry</span>
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        </div>

        {/* Search */}
        <search className="qp-nav-search">
          <label htmlFor={searchId} className="visually-hidden">
            Search diary entries
          </label>
          <Search size={15} className="qp-nav-search-icon" aria-hidden="true" />
          <input
            id={searchId}
            type="search"
            className="qp-nav-search-input"
            placeholder="Search words, titles, or dates…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autocorrect="off"
            spellCheck={false}
          />
        </search>

        {/* Filter tabs */}
        <div className="qp-nav-tabs" role="tablist" aria-label="Entry filters">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'all'}
            className={`qp-nav-tab ${activeTab === 'all' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('all')}
          >
            All Pages
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'bookmarks'}
            className={`qp-nav-tab ${activeTab === 'bookmarks' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('bookmarks')}
          >
            <Bookmark size={13} aria-hidden="true" />
            <span>Bookmarked</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'calendar'}
            className={`qp-nav-tab ${activeTab === 'calendar' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('calendar')}
          >
            <CalendarIcon size={13} aria-hidden="true" />
            <span>Calendar</span>
          </button>
        </div>

        {/* Body */}
        <div className="qp-nav-body">
          {activeTab === 'calendar' ? (
            <Calendar
              entries={entries}
              onSelectDate={(idx) => {
                onSelectPage(idx);
                onClose();
              }}
              onCreateForDate={(isoDate) => {
                onCreateForDate(isoDate);
                onClose();
              }}
            />
          ) : filteredEntries.length === 0 ? (
            <p className="qp-nav-empty">
              {query
                ? 'No pages match that remembrance.'
                : activeTab === 'bookmarks'
                ? 'No pages have been bookmarked yet.'
                : 'Your diary awaits its first words.'}
            </p>
          ) : (
            <ul className="qp-nav-list">
              {filteredEntries.map(({ entry, index }) => {
                const isCurrent = index === currentPageIndex;
                const snippet = (entry.content || '').trim().slice(0, 90);
                return (
                  <li key={entry.id}>
                    <button
                      type="button"
                      className={`qp-nav-item ${isCurrent ? 'is-current' : ''}`}
                      onClick={() => {
                        onSelectPage(index);
                        onClose();
                      }}
                    >
                      <div className="qp-nav-item-top">
                        <span className="qp-nav-item-date">
                          {formatDisplayDate(entry.entryDate)}
                        </span>
                        {entry.isBookmarked && (
                          <Bookmark
                            size={13}
                            fill="currentColor"
                            className="qp-nav-item-bookmark"
                            aria-label="Bookmarked"
                          />
                        )}
                      </div>
                      <strong className="qp-nav-item-title">
                        {entry.title || 'Untitled Remembrance'}
                      </strong>
                      {snippet && (
                        <span className="qp-nav-item-snippet">
                          {snippet}
                          {entry.content.length > 90 ? '…' : ''}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>
    </div>
  );
}

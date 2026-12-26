import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { formatLocalDateISO } from '../../services/diaryStorage';
import './Calendar.css';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export default function Calendar({ entries, onSelectDate, onCreateForDate }) {
  const [cursorDate, setCursorDate] = useState(() => {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), 1);
  });

  const year = cursorDate.getFullYear();
  const month = cursorDate.getMonth();

  const entriesByDate = useMemo(() => {
    const map = new Map();
    entries.forEach((entry, index) => {
      if (!map.has(entry.entryDate)) {
        map.set(entry.entryDate, []);
      }
      map.get(entry.entryDate).push({ entry, index });
    });
    return map;
  }, [entries]);

  const monthLabel = new Intl.DateTimeFormat('en-US', {
    month: 'long',
    year: 'numeric',
  }).format(cursorDate);

  const firstDayOfWeek = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const todayISO = formatLocalDateISO();

  const cells = [];
  for (let i = 0; i < firstDayOfWeek; i += 1) {
    cells.push(null);
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    const iso = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    cells.push({
      day,
      iso,
      matches: entriesByDate.get(iso) || [],
      isToday: iso === todayISO,
    });
  }

  return (
    <div className="qp-calendar">
      <div className="qp-calendar-header">
        <button
          type="button"
          className="qp-cal-nav-btn"
          onClick={() => setCursorDate(new Date(year, month - 1, 1))}
          aria-label="Previous month"
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <h3 className="qp-cal-month">{monthLabel}</h3>
        <button
          type="button"
          className="qp-cal-nav-btn"
          onClick={() => setCursorDate(new Date(year, month + 1, 1))}
          aria-label="Next month"
        >
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>

      <div className="qp-cal-weekdays" aria-hidden="true">
        {WEEKDAYS.map((d) => (
          <span key={d}>{d}</span>
        ))}
      </div>

      <div className="qp-cal-grid" role="grid" aria-label={monthLabel}>
        {cells.map((cell, idx) => {
          if (!cell) {
            return <span key={`empty-${idx}`} className="qp-cal-empty" />;
          }
          const hasEntries = cell.matches.length > 0;
          return (
            <button
              key={cell.iso}
              type="button"
              className={`qp-cal-day ${hasEntries ? 'has-entry' : ''} ${
                cell.isToday ? 'is-today' : ''
              }`}
              onClick={() => {
                if (hasEntries) {
                  onSelectDate(cell.matches[0].index);
                } else {
                  onCreateForDate(cell.iso);
                }
              }}
              aria-label={
                hasEntries
                  ? `${cell.iso}, ${cell.matches.length} ${
                      cell.matches.length === 1 ? 'entry' : 'entries'
                    }. Open entry.`
                  : `${cell.iso}, no entries. Create new entry.`
              }
            >
              <span>{cell.day}</span>
              {hasEntries && <span className="qp-cal-dot" aria-hidden="true" />}
            </button>
          );
        })}
      </div>

      <p className="qp-cal-legend">
        Marked dates hold remembrances. Select any empty date to begin a page there.
      </p>
    </div>
  );
}

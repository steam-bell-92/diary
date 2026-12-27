import {
  Volume2,
  VolumeX,
  Sparkles,
  Pause,
  BookMarked,
  Cloud,
} from 'lucide-react';
import DiaryCover from '../Diary/DiaryCover';
import {
  cloudBadgeTone,
  cloudShortLabel,
  cloudStateText,
} from '../Cloud/cloudLabels';
import './Desk.css';

export default function Desk({
  coverTheme,
  viewState,
  ambientEnabled,
  soundEnabled,
  onOpenDiary,
  onToggleCoverTheme,
  onToggleAmbient,
  onToggleSound,
  onOpenCloud,
  cloudState = 'unconfigured',
  cloudConflictCount = 0,
}) {
  return (
    <main className="qp-desk">
      {/* Subtle wood grain & vignette */}
      <div className="qp-desk-wood" aria-hidden="true" />
      <div className="qp-desk-vignette" aria-hidden="true" />

      {/* Top atmospheric controls */}
      <header className="qp-desk-header">
        <div className="qp-desk-title-block">
          <h1 className="qp-desk-title">The Quiet Pages</h1>
          <p className="qp-desk-subtitle">
            Some moments deserve a place beyond memory.
          </p>
        </div>

        <div className="qp-desk-controls" aria-label="Atmosphere and cover preferences">
          <button
            type="button"
            className="qp-desk-pill"
            onClick={onToggleCoverTheme}
            aria-label={`Switch leather cover (currently ${
              coverTheme === 'walnut' ? 'Antique Walnut' : 'Forest Green'
            })`}
          >
            <BookMarked size={15} aria-hidden="true" />
            <span>{coverTheme === 'walnut' ? 'Walnut' : 'Forest'}</span>
          </button>

          <button
            type="button"
            className="qp-desk-pill"
            onClick={onToggleAmbient}
            aria-label={ambientEnabled ? 'Pause ambient particles' : 'Play ambient particles'}
          >
            {ambientEnabled ? (
              <Pause size={15} aria-hidden="true" />
            ) : (
              <Sparkles size={15} aria-hidden="true" />
            )}
            <span>{ambientEnabled ? 'Pause Magic' : 'Quiet Magic'}</span>
          </button>

          <button
            type="button"
            className="qp-desk-pill"
            onClick={onToggleSound}
            aria-pressed={soundEnabled}
            aria-label={soundEnabled ? 'Mute ambient sound' : 'Play ambient sound'}
          >
            {soundEnabled ? (
              <Volume2 size={15} aria-hidden="true" />
            ) : (
              <VolumeX size={15} aria-hidden="true" />
            )}
            <span>{soundEnabled ? 'Sound On' : 'Sound Off'}</span>
          </button>

          <button
            type="button"
            className={`qp-desk-pill qp-desk-cloud-pill is-${cloudBadgeTone(cloudState)}`}
            onClick={() => onOpenCloud?.()}
            aria-label={`Cloud account, devices and sync: ${cloudStateText(cloudState)}`}
            title={cloudStateText(cloudState)}
          >
            <Cloud size={15} aria-hidden="true" />
            <span>{cloudShortLabel(cloudState, cloudConflictCount)}</span>
          </button>
        </div>
      </header>

      {/* Centerpiece: Dried botanicals + Diary + Fountain Pen */}
      <section className="qp-desk-stage" aria-label="Reading desk">
        {/* Dried botanical sprig (left) */}
        <svg
          className="qp-desk-botanical"
          viewBox="0 0 120 240"
          aria-hidden="true"
        >
          <path
            d="M62 225 C58 175, 56 115, 68 24"
            fill="none"
            stroke="#8b7365"
            strokeWidth="1.6"
          />
          <path
            d="M60 170 C40 156, 26 142, 24 128 C38 134, 52 148, 60 170 Z"
            fill="#6a5a4e"
            opacity="0.7"
          />
          <path
            d="M60 142 C82 128, 96 116, 98 102 C82 108, 68 122, 60 142 Z"
            fill="#6a5a4e"
            opacity="0.65"
          />
          <path
            d="M62 104 C44 92, 32 78, 32 66 C46 72, 56 86, 62 104 Z"
            fill="#7d6a5d"
            opacity="0.72"
          />
          <circle cx="68" cy="24" r="4" fill="#a58c83" opacity="0.8" />
          <circle cx="61" cy="38" r="3" fill="#a58c83" opacity="0.7" />
          <circle cx="74" cy="44" r="3.2" fill="#a58c83" opacity="0.7" />
        </svg>

        <DiaryCover
          coverTheme={coverTheme}
          isFocused={viewState === 'unlocking'}
          isOpening={viewState === 'opening'}
          isClosing={viewState === 'closing'}
          onOpenClick={onOpenDiary}
        />

        {/* Antique brass & walnut fountain pen (right) */}
        <svg
          className="qp-desk-pen"
          viewBox="0 0 60 280"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="penBody" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#2a1d15" />
              <stop offset="45%" stopColor="#5c4230" />
              <stop offset="100%" stopColor="#231710" />
            </linearGradient>
            <linearGradient id="penGold" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#8b6a3b" />
              <stop offset="50%" stopColor="#cfa86a" />
              <stop offset="100%" stopColor="#7a5b2f" />
            </linearGradient>
          </defs>
          {/* Nib */}
          <path d="M30 14 L23 42 L37 42 Z" fill="url(#penGold)" />
          <line x1="30" y1="16" x2="30" y2="36" stroke="#34271f" strokeWidth="1" />
          <circle cx="30" cy="30" r="1.4" fill="#34271f" />
          {/* Collar */}
          <rect x="22" y="42" width="16" height="10" rx="2" fill="url(#penGold)" />
          {/* Barrel */}
          <path
            d="M22 52 L38 52 L36 244 Q30 258 24 244 Z"
            fill="url(#penBody)"
          />
          {/* Gold band */}
          <rect x="22.5" y="138" width="15" height="6" fill="url(#penGold)" />
          <rect x="24" y="236" width="12" height="5" rx="1" fill="url(#penGold)" />
        </svg>
      </section>

      <footer className="qp-desk-footer">
        <span>Private &amp; Local-First · Encrypted in Your Browser</span>
      </footer>
    </main>
  );
}

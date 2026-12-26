import './AmbientEffects.css';

const DUST_PARTICLES = [
  { id: 1, left: '12%', top: '24%', size: 2.5, delay: '0s', duration: '14s' },
  { id: 2, left: '28%', top: '65%', size: 2, delay: '-4s', duration: '18s' },
  { id: 3, left: '44%', top: '18%', size: 3, delay: '-7s', duration: '16s' },
  { id: 4, left: '62%', top: '72%', size: 2, delay: '-2s', duration: '20s' },
  { id: 5, left: '78%', top: '34%', size: 2.5, delay: '-9s', duration: '15s' },
  { id: 6, left: '86%', top: '58%', size: 2, delay: '-5s', duration: '19s' },
  { id: 7, left: '18%', top: '80%', size: 2.5, delay: '-11s', duration: '17s' },
  { id: 8, left: '53%', top: '46%', size: 2, delay: '-3s', duration: '21s' },
];

const FIREFLIES = [
  { id: 'f1', left: '16%', top: '32%', delay: '0s', duration: '11s' },
  { id: 'f2', left: '82%', top: '26%', delay: '-5s', duration: '13s' },
  { id: 'f3', left: '74%', top: '76%', delay: '-2.5s', duration: '12s' },
];

export default function AmbientEffects({ enabled }) {
  return (
    <div
      className={`qp-ambient ${enabled ? 'is-active' : 'is-paused'}`}
      aria-hidden="true"
    >
      <div className="qp-candle-aura" />

      {enabled && (
        <>
          <div className="qp-dust-layer">
            {DUST_PARTICLES.map((p) => (
              <span
                key={p.id}
                className="qp-dust-mote"
                style={{
                  left: p.left,
                  top: p.top,
                  width: `${p.size}px`,
                  height: `${p.size}px`,
                  animationDelay: p.delay,
                  animationDuration: p.duration,
                }}
              />
            ))}
          </div>

          <div className="qp-firefly-layer">
            {FIREFLIES.map((f) => (
              <span
                key={f.id}
                className="qp-firefly"
                style={{
                  left: f.left,
                  top: f.top,
                  animationDelay: f.delay,
                  animationDuration: f.duration,
                }}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

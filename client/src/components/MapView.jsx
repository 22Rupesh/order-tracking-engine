const W = 440;
const H = 260;
const PAD = 40;

/**
 * Lightweight stylised map (no external tiles/network): plots the demo kitchen,
 * drop-off and the live rider position from real API coordinates.
 */
export default function MapView({ near, dropoff, rider, status }) {
  const restaurant = near && Number.isFinite(Number(near.lat)) ? near : { lat: 12.9716, lng: 77.5946 };
  const drop =
    dropoff && Number.isFinite(Number(dropoff.lat)) && Number.isFinite(Number(dropoff.lng))
      ? { lat: Number(dropoff.lat), lng: Number(dropoff.lng) }
      : null;
  const riderPoint =
    rider && Number.isFinite(Number(rider.lat)) && Number.isFinite(Number(rider.lng))
      ? { lat: Number(rider.lat), lng: Number(rider.lng) }
      : null;

  const points = [restaurant, drop, riderPoint].filter(Boolean);
  const lats = points.map((p) => p.lat);
  const lngs = points.map((p) => p.lng);
  const rawMinLat = Math.min(...lats);
  const rawMaxLat = Math.max(...lats);
  const rawMinLng = Math.min(...lngs);
  const rawMaxLng = Math.max(...lngs);
  const latSpan = Math.max(rawMaxLat - rawMinLat, 0.006);
  const lngSpan = Math.max(rawMaxLng - rawMinLng, 0.008);
  const minLat = rawMinLat - latSpan * 0.32;
  const maxLat = rawMaxLat + latSpan * 0.32;
  const minLng = rawMinLng - lngSpan * 0.28;
  const maxLng = rawMaxLng + lngSpan * 0.28;

  const project = (p) => ({
    x: PAD + ((p.lng - minLng) / (maxLng - minLng)) * (W - PAD * 2),
    y: H - PAD - ((p.lat - minLat) / (maxLat - minLat)) * (H - PAD * 2),
  });

  const rPoint = project(restaurant);
  const dPoint = drop ? project(drop) : null;
  const riderPos = riderPoint ? project(riderPoint) : null;
  const delivered = status === 'DELIVERED';

  // Gentle curve between kitchen and drop-off.
  let path = '';
  let control = null;
  if (dPoint) {
    const mx = (rPoint.x + dPoint.x) / 2;
    const my = (rPoint.y + dPoint.y) / 2;
    const dx = dPoint.x - rPoint.x;
    const dy = dPoint.y - rPoint.y;
    const len = Math.hypot(dx, dy) || 1;
    control = { x: mx + (-dy / len) * len * 0.12, y: my + (dx / len) * len * 0.12 };
    path = `M ${rPoint.x} ${rPoint.y} Q ${control.x} ${control.y} ${dPoint.x} ${dPoint.y}`;
  }

  return (
    <div className="map-card">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Live order map">
        <defs>
          <linearGradient id="map-bg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#fff6ee" />
            <stop offset="1" stopColor="#ffe9df" />
          </linearGradient>
        </defs>
        <rect x="0" y="0" width={W} height={H} rx="18" fill="url(#map-bg)" />
        <g opacity="0.55" stroke="#f0c9b8" strokeWidth="7" strokeLinecap="round">
          <path d="M -10 70 H 450" />
          <path d="M -10 196 H 450" />
          <path d="M 104 -10 V 270" />
          <path d="M 300 -10 V 270" />
        </g>
        <g opacity="0.35" stroke="#ffffff" strokeWidth="2" strokeLinecap="round">
          <path d="M -10 70 H 450" />
          <path d="M -10 196 H 450" />
          <path d="M 104 -10 V 270" />
          <path d="M 300 -10 V 270" />
        </g>
        <path
          d="M 30 226 C 120 170 150 250 250 205 S 380 190 430 130"
          fill="none"
          stroke="#bfe3f5"
          strokeWidth="10"
          strokeLinecap="round"
          opacity="0.65"
        />

        {dPoint && (
          <>
            <path d={path} fill="none" stroke="#ffd6cb" strokeWidth="9" strokeLinecap="round" />
            <path
              d={path}
              fill="none"
              stroke="#e63b2e"
              strokeWidth="3.2"
              strokeLinecap="round"
              strokeDasharray="2 9"
              className="route-dash"
            />
          </>
        )}

        {}
        <g>
          <circle cx={rPoint.x} cy={rPoint.y} r="15" fill="#e63b2e" />
          <circle cx={rPoint.x} cy={rPoint.y} r="15" fill="none" stroke="#fff" strokeWidth="3" />
          <text x={rPoint.x} y={rPoint.y + 5} textAnchor="middle" fontSize="14">
            🍳
          </text>
          <text x={rPoint.x} y={rPoint.y + 31} textAnchor="middle" className="map-label">
            Kitchen
          </text>
        </g>

        {dPoint && (
          <g>
            <circle cx={dPoint.x} cy={dPoint.y} r="15" fill="#241f1c" />
            <circle cx={dPoint.x} cy={dPoint.y} r="15" fill="none" stroke="#fff" strokeWidth="3" />
            <text x={dPoint.x} y={dPoint.y + 5} textAnchor="middle" fontSize="13">
              🏠
            </text>
            <text x={dPoint.x} y={dPoint.y + 31} textAnchor="middle" className="map-label">
              You
            </text>
          </g>
        )}

        {riderPos && (
          <g
            className={`rider-marker ${delivered ? 'rider-arrived' : ''}`}
            style={{ transform: `translate(${riderPos.x}px, ${riderPos.y}px)` }}
          >
            <circle r="24" fill="#e63b2e" opacity="0.14" className="rider-pulse" />
            <circle r="17" fill="#ffffff" stroke="#e63b2e" strokeWidth="3.2" />
            <text x="0" y="5" textAnchor="middle" fontSize="15">
              🛵
            </text>
          </g>
        )}
      </svg>
      <div className="map-legend">
        <span>
          <i className="legend-dot kitchen" /> Kitchen
        </span>
        <span>
          <i className="legend-dot rider" /> Rider
        </span>
        <span>
          <i className="legend-dot you" /> Drop-off
        </span>
      </div>
    </div>
  );
}

import { haversineKm } from '../utils/geo.js';

/**
 * Returns { lat, lng } for a Restaurant document/lean object.
 * @param {{location?: {coordinates?: number[]}} | null | undefined} restaurant
 */
export function restaurantLatLng(restaurant) {
  const coords = restaurant?.location?.coordinates;
  if (!Array.isArray(coords) || coords.length !== 2) return null;
  const [lng, lat] = coords.map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

/**
 * Dynamic ETA formula (M5):
 *  - pre-pickup: rider -> restaurant (if rider located) + restaurant -> customer
 *  - after pickup: rider -> customer
 *  - effective speed = rolling rider speed if > 3 km/h, clamped [10, 45], default 25
 *  - eta_seconds = round(totalKm / speedKmh * 3600) + (prePickup ? 120 : 0)
 *  - 0 once DELIVERED (or CANCELLED)
 *
 * @param {{
 *   order: { status: string, dropoff?: { lat: number, lng: number } },
 *   restaurant?: { location?: { coordinates?: number[] } } | null,
 *   riderLoc?: { lat?: number, lng?: number, speed_kmh?: number, speedKmh?: number } | null,
 *   now?: number,
 *   baseSpeedKmh?: number,
 * }} args
 */
export function computeEta({ order, restaurant, riderLoc, now = Date.now(), baseSpeedKmh = 25 }) {
  const terminal = order.status === 'DELIVERED' || order.status === 'CANCELLED';
  if (terminal) {
    return {
      eta_seconds: 0,
      eta_iso: null,
      distance_km: 0,
      speed_kmh: baseSpeedKmh,
    };
  }

  const drop = {
    lat: Number(order.dropoff?.lat),
    lng: Number(order.dropoff?.lng),
  };
  const rest = restaurantLatLng(restaurant) || drop;
  const hasRider =
    riderLoc &&
    riderLoc.lat !== null &&
    riderLoc.lat !== undefined &&
    riderLoc.lng !== null &&
    riderLoc.lng !== undefined &&
    Number.isFinite(Number(riderLoc.lat)) &&
    Number.isFinite(Number(riderLoc.lng));
  const rider = hasRider ? { lat: Number(riderLoc.lat), lng: Number(riderLoc.lng) } : null;

  const prePickup = order.status !== 'PICKED_UP';
  let totalKm;
  if (prePickup) {
    const leg1 = rider ? haversineKm(rider, rest) : 0;
    const leg2 = haversineKm(rest, drop);
    totalKm = leg1 + leg2;
  } else {
    totalKm = rider ? haversineKm(rider, drop) : haversineKm(rest, drop);
  }

  const rawSpeed = Number(riderLoc?.speed_kmh ?? riderLoc?.speedKmh);
  let speed = Number.isFinite(rawSpeed) && rawSpeed > 3 ? rawSpeed : baseSpeedKmh;
  speed = Math.min(45, Math.max(10, speed));

  const eta = Math.max(0, Math.round((totalKm / speed) * 3600) + (prePickup ? 120 : 0));
  return {
    eta_seconds: eta,
    eta_iso: eta > 0 ? new Date(now + eta * 1000).toISOString() : new Date(now).toISOString(),
    distance_km: Math.round(totalKm * 100) / 100,
    speed_kmh: Math.round(speed * 100) / 100,
  };
}

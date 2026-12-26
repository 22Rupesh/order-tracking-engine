const EARTH_RADIUS_KM = 6371.0088;
const toRad = (deg) => (deg * Math.PI) / 180;

/**
 * Great-circle distance between two lat/lng points in kilometres.
 * Accepts { lat, lng } or { lat, lon } objects (number-ish values).
 * @param {{lat:number,lng:number}} a
 * @param {{lat:number,lng:number}} b
 * @returns {number}
 */
export function haversineKm(a, b) {
  const lat1 = Number(a.lat);
  const lng1 = Number(a.lng);
  const lat2 = Number(b.lat);
  const lng2 = Number(b.lng);
  if (![lat1, lng1, lat2, lng2].every(Number.isFinite)) return 0;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Computes a coordinate offset for a given distance (km) and bearing (radians).
 * Used by the eval actor seeder and simulator for deterministic jitter.
 * @param {number} lat
 * @param {number} lng
 * @param {number} distanceKm
 * @param {number} [bearingRad]
 */
export function offsetLatLng(lat, lng, distanceKm, bearingRad = Math.random() * Math.PI * 2) {
  const dLat = (distanceKm / 111.32) * Math.cos(bearingRad);
  const dLng = (distanceKm / (111.32 * Math.cos(toRad(lat)) || 1)) * Math.sin(bearingRad);
  return {
    lat: Number((lat + dLat).toFixed(6)),
    lng: Number((lng + dLng).toFixed(6)),
  };
}

export function isValidLatLng(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

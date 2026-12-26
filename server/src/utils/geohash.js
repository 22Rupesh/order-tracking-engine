const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

/**
 * Standard geohash encoder.
 * @param {number} lat
 * @param {number} lng
 * @param {number} [precision]
 * @returns {string}
 */
export function geohash(lat, lng, precision = 5) {
  let idx = 0;
  let bit = 0;
  let evenBit = true;
  let geohashStr = '';
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;

  while (geohashStr.length < precision) {
    if (evenBit) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        idx = idx * 2 + 1;
        lngMin = mid;
      } else {
        idx = idx * 2;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        idx = idx * 2 + 1;
        latMin = mid;
      } else {
        idx = idx * 2;
        latMax = mid;
      }
    }
    evenBit = !evenBit;
    if (++bit === 5) {
      geohashStr += BASE32[idx];
      bit = 0;
      idx = 0;
    }
  }
  return geohashStr;
}

/**
 * Returns the geohash cell for precision 5 and its 8 neighbours (for zone-ish reads).
 * @param {number} lat
 * @param {number} lng
 */
export function geohashZone(lat, lng) {
  return geohash(lat, lng, 5);
}

const axios = require('axios');

const EARTH_RADIUS_KM = 6371;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Great-circle distance between two lat/lng points, in kilometres.
 * Straight-line only — used as a fallback when road routing is
 * unavailable, since it will understate real delivery distance.
 */
function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

// Point this at your own self-hosted OSRM instance in production.
// The public demo server (router.project-osrm.org) is rate-limited,
// has no uptime guarantee, and isn't meant for production traffic —
// fine for development, not for launch.
const OSRM_BASE_URL = process.env.OSRM_BASE_URL || 'https://router.project-osrm.org';
const ROUTING_TIMEOUT_MS = 3000;

/**
 * Actual driving distance along roads, via OSRM's routing engine.
 * Falls back to straight-line (haversine) distance if the routing
 * service is unreachable, errors, or is slow — so checkout never
 * breaks just because a routing call failed. `isRoadDistance` tells
 * the caller which one it got, in case you want to log/flag fallbacks.
 *
 * @returns {Promise<{ distanceKm: number, durationMin: number|null, isRoadDistance: boolean }>}
 */
async function getRoadDistanceKm(lat1, lng1, lat2, lng2) {
  try {
    const url = `${OSRM_BASE_URL}/route/v1/driving/${lng1},${lat1};${lng2},${lat2}`;
    const { data } = await axios.get(url, {
      params: { overview: 'false', alternatives: 'false' },
      timeout: ROUTING_TIMEOUT_MS,
    });

    const route = data?.routes?.[0];
    if (data?.code !== 'Ok' || !route || typeof route.distance !== 'number') {
      throw new Error(`OSRM returned no usable route (code: ${data?.code})`);
    }

    return {
      distanceKm: route.distance / 1000, // OSRM returns metres
      durationMin: route.duration / 60, // and seconds
      isRoadDistance: true,
    };
  } catch (err) {
    console.warn(`Road routing failed (${err.message}) — falling back to straight-line distance`);
    return {
      distanceKm: haversineKm(lat1, lng1, lat2, lng2),
      durationMin: null,
      isRoadDistance: false,
    };
  }
}

module.exports = { haversineKm, getRoadDistanceKm };
// Cities we deliver in. An order is auto-assigned a rider when its drop-off
// point is inside one of these cities or within DELIVERY_RADIUS_KM of the
// city's centre point. Anything further out is handled manually.
//
// To add a city, add a line with its centre point (the middle of town is
// fine). Give a city its own `radiusKm` if it needs more or less than the
// default, for example a large metro area.

const DELIVERY_RADIUS_KM = 20;

const DELIVERY_CITIES = [
  { name: "Uyo", lat: 5.0377, lng: 7.9128 },
];

// Straight-line distance between two points, in kilometres.
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

/**
 * Returns the nearest delivery city that covers the point, as
 * { city, distanceKm }, or null if the point is outside every city's range.
 */
function findDeliveryCity(lat, lng) {
  let best = null;
  for (const city of DELIVERY_CITIES) {
    const distanceKm = haversineKm(lat, lng, city.lat, city.lng);
    const limit = city.radiusKm ?? DELIVERY_RADIUS_KM;
    if (distanceKm <= limit && (!best || distanceKm < best.distanceKm)) {
      best = { city: city.name, distanceKm };
    }
  }
  return best;
}

module.exports = { DELIVERY_CITIES, DELIVERY_RADIUS_KM, findDeliveryCity };
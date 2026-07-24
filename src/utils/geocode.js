/**
 * Forward geocodes a plain-text address into GeoJSON-ready coordinates
 * using OpenStreetMap's free Nominatim API.
 *
 * Returns null on failure rather than throwing, so a bad/incomplete address
 * doesn't block the rest of a profile update — the vendor keeps their old
 * coordinates and can retry with a clearer address.
 */
const geocodeAddress = async (address) => {
  if (!address || !address.trim()) return null;

  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(
        address
      )}&limit=1`,
      {
        headers: {
          // Nominatim's usage policy requires a descriptive User-Agent
          // identifying the application making requests.
          'User-Agent': 'EmberApp/1.0 (contact@yourdomain.com)',
        },
      }
    );

    if (!res.ok) return null;

    const results = await res.json();
    if (!results.length) return null;

    const lat = parseFloat(results[0].lat);
    const lng = parseFloat(results[0].lon);

    if (Number.isNaN(lat) || Number.isNaN(lng)) return null;

    console.log(lat, lng)

    return { lat, lng };
  } catch (err) {
    console.error('Geocoding failed:', err.message);
    return null;
  }
};

module.exports = { geocodeAddress };
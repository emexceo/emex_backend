/**
 * Forward geocodes a plain-text address into coordinates
 * using OpenStreetMap's Nominatim API.
 *
 * Returns null on failure so geocoding problems do not block
 * vendor/profile updates.
 */

const geocodeAddress = async (address) => {
  if (!address || !address.trim()) {
    return null;
  }

  const controller = new AbortController();

  // Don't allow an external API to hold the request indefinitely.
  const timeout = setTimeout(() => {
    controller.abort();
  }, 10000);

  try {
    const url = new URL(
      "https://nominatim.openstreetmap.org/search"
    );

    url.searchParams.set("format", "json");
    url.searchParams.set("q", address.trim());
    url.searchParams.set("limit", "1");
    url.searchParams.set("countrycodes", "ng");

    const res = await fetch(url, {
      method: "GET",
      signal: controller.signal,
      headers: {
        "User-Agent": "EmberStores/1.0 (support@emexstores.com)",
        Accept: "application/json",
      },
    });

    if (!res.ok) {
      console.error(
        `Nominatim returned HTTP ${res.status}: ${res.statusText}`
      );

      return null;
    }

    const results = await res.json();

    if (!Array.isArray(results) || results.length === 0) {
      console.log(`No coordinates found for: ${address}`);
      return null;
    }

    const lat = Number(results[0].lat);
    const lng = Number(results[0].lon);

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      console.error("Invalid coordinates returned by Nominatim");
      return null;
    }

    return {
      lat,
      lng,
    };
  } catch (err) {
    if (err.name === "AbortError") {
      console.error(
        `Geocoding timeout for address: ${address}`
      );
    } else {
      console.error(
        `Geocoding failed for "${address}":`,
        err.message
      );
    }

    return null;
  } finally {
    clearTimeout(timeout);
  }
};

module.exports = {
  geocodeAddress,
};
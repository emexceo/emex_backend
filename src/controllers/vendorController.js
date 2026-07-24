const asyncHandler = require('express-async-handler');
const Vendor = require('../models/Vendor');
const { uploadBuffer } = require('../utils/cloudinary');
const { geocodeAddress } = require('../utils/geocode');

// @desc   Get vendors near a location, optionally filtered by type, sorted
//         by distance (default) or by a recommendation score.
// @route  GET /api/vendors?lng=..&lat=..&radiusKm=5&type=restaurant&sort=recommended
// @access Public
const getVendors = async (req, res) => {
  const { lat, lng, radius, type, search, sort } = req.query;

  const hasCoords = lat && lng;
  const radiusKm = Number(radius || 10);
  const sortMode = sort === 'recommended' ? 'recommended' : 'distance';

  // Non-geo filters, applied either inside the $geoNear stage's `query`
  // option or as a plain filter when there's no location to search from.
  const filters = {};
  if (type) filters.type = type;
  if (search) filters.businessName = { $regex: search, $options: 'i' };

  let vendors;

  if (hasCoords) {
    const pipeline = [
      {
        $geoNear: {
          near: {
            type: 'Point',
            coordinates: [Number(lng), Number(lat)],
          },
          distanceField: 'distanceMeters',
          maxDistance: radiusKm * 1000, // km → meters
          spherical: true,
          query: filters, // type/search applied here, before distance calc
        },
      },
      {
        // Round to 1 decimal so the UI isn't showing "3.284729km"
        $addFields: {
          distanceKm: {
            $round: [{ $divide: ['$distanceMeters', 1000] }, 1],
          },
        },
      },
    ];

    if (sortMode === 'recommended') {
      pipeline.push(
        {
          // Blend rating and review volume into one score so a 5.0 from a
          // single review doesn't outrank a 4.6 from hundreds — and give
          // vendors with no reviews yet a small neutral baseline instead of
          // getting sorted to the very bottom by a null rating.
          $addFields: {
            recommendationScore: {
              $add: [
                { $multiply: [{ $ifNull: ['$rating', 3] }, 10] },
                {
                  $multiply: [
                    {
                      $min: [
                        { $ln: { $add: [{ $ifNull: ['$numReviews', 0] }, 1] } },
                        4, // caps review-volume influence so it can't dominate rating
                      ],
                    },
                    3,
                  ],
                },
                // Small nudge toward closer vendors so "recommended" still
                // leans local rather than surfacing a great spot at the
                // very edge of the radius over an equally good one nearby.
                { $multiply: [{ $subtract: [radiusKm, '$distanceKm'] }, 0.3] },
              ],
            },
          },
        },
        { $sort: { recommendationScore: -1 } },
        { $project: { distanceMeters: 0, recommendationScore: 0 } }
      );
    } else {
      pipeline.push(
        { $project: { distanceMeters: 0 } },
        { $sort: { distanceKm: 1 } }
      );
    }

    vendors = await Vendor.aggregate(pipeline);
  } else {
    // No coordinates — recommended just falls back to rating desc, distance
    // sort has nothing to sort by so it falls back to insertion order.
    const query = Vendor.find(filters);
    vendors = await (sortMode === 'recommended'
      ? query.sort({ rating: -1 })
      : query);
  }

  res.json({ data: vendors });
};


// @desc   Get single vendor
// @route  GET /api/vendors/:id
// @access Public
const getVendorById = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findById(req.params.id);
  if (!vendor) {
    res.status(404);
    throw new Error('Vendor not found');
  }
  res.json({ success: true, data: vendor });
});

// @desc   Get the vendor profile belonging to the logged-in vendor user
// @route  GET /api/vendors/me
// @access Private (vendor)
const getMyVendorProfile = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error('Vendor profile not found');
  }
  res.json({ success: true, data: vendor });
});

// @desc   Update own vendor profile
// @route  PUT /api/vendors/me
// @access Private (vendor)
const updateMyVendorProfile = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error('Vendor profile not found');
  }

  const allowedFields = [
    'businessName', 'description', 'logoUrl', 'coverImageUrl', 'categories',
    'address', 'location', 'contactPhone', 'openingHours', 'minOrderAmount',
    'deliveryFee', 'avgPrepTimeMins',
  ];

  const addressChanged =
    req.body.address !== undefined && req.body.address !== vendor.address;

  allowedFields.forEach((field) => {
    if (req.body[field] !== undefined) vendor[field] = req.body[field];
  });

  // Re-geocode automatically whenever the address text changes, so the
  // vendor never has to think about coordinates at all — just the address.
  // Skip this if the client explicitly sent `location` itself (e.g. from a
  // "use my location" flow elsewhere), so we don't overwrite a more precise
  // GPS-derived pin with a coarser address lookup.
  if (addressChanged && req.body.location === undefined) {
    const coords = await geocodeAddress(req.body.address);
    if (coords) {
      vendor.location = {
        type: 'Point',
        coordinates: [coords.lng, coords.lat], // GeoJSON order: [lng, lat]
      };
    }
    // If geocoding fails, we deliberately leave the previous location
    // untouched rather than nulling it out — an old, roughly-correct pin
    // is better than none for search/distance features.
  }

  await vendor.save();

  res.json({ success: true, data: vendor });
});

// @desc   Get the logged-in vendor's own open/closed status (lightweight —
// avoids fetching the full profile just to read one field)
// @route  GET /api/vendors/me/status
// @access Private (vendor)
const getMyOpenStatus = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id }).select('isOpen');

  if (!vendor) {
    res.status(404);
    throw new Error('Vendor profile not found');
  }

  res.json({ success: true, data: { isOpen: vendor.isOpen } });
});

// @desc   Toggle open/closed status
// @route  PATCH /api/vendors/me/status
// @access Private (vendor)
const toggleOpenStatus = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error('Vendor profile not found');
  }
  vendor.isOpen = req.body.isOpen !== undefined ? req.body.isOpen : !vendor.isOpen;
  await vendor.save();
  res.json({ success: true, data: { isOpen: vendor.isOpen } });
});

// @desc   Upload/replace the vendor's logo image
// @route  POST /api/vendors/me/logo
// @access Private (vendor)
const uploadVendorLogo = asyncHandler(async (req, res) => {
  if (!req.file) {
    res.status(400);
    throw new Error('No image file was provided');
  }

  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error('Vendor profile not found');
  }

  const result = await uploadBuffer(req.file.buffer, 'ember/vendor-logos');
  vendor.profileImage = result.secure_url;
  await vendor.save();

  res.json({ success: true, data: { logoUrl: vendor.logoUrl } });
});

// @desc   Upload/replace the vendor's cover/banner image
// @route  POST /api/vendors/me/cover
// @access Private (vendor)
const uploadVendorCoverImage = asyncHandler(async (req, res) => {
  if (!req.file) {
    res.status(400);
    throw new Error('No image file was provided');
  }

  const vendor = await Vendor.findOne({ owner: req.user._id });
  if (!vendor) {
    res.status(404);
    throw new Error('Vendor profile not found');
  }

  const result = await uploadBuffer(req.file.buffer, 'ember/vendor-covers');
  vendor.bannerImage = result.secure_url;
  await vendor.save();

  res.json({ success: true, data: { coverImageUrl: vendor.coverImageUrl } });
});

// @desc   Admin: approve a vendor
// @route  PATCH /api/vendors/:id/approve
// @access Private (admin)
const approveVendor = asyncHandler(async (req, res) => {
  console.log(req.params.id)
  const vendor = await Vendor.findByIdAndUpdate(
    req.params.id,
    { isApproved: true },
    { new: true }
  );
  if (!vendor) {
    res.status(404);
    throw new Error('Vendor not found');
  }
  res.json({ success: true, data: vendor });
});

module.exports = {
  getVendors,
  getVendorById,
  getMyVendorProfile,
  updateMyVendorProfile,
  toggleOpenStatus,
  getMyOpenStatus,
  uploadVendorLogo,
  uploadVendorCoverImage,
  approveVendor,
};
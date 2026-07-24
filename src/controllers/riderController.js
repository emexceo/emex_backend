const asyncHandler = require('express-async-handler');
const Rider = require('../models/Rider');

// @desc   Get logged-in rider's profile
// @route  GET /api/riders/me
// @access Private (rider)
const getMyRiderProfile = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error('Rider profile not found');
  }
  res.json({ success: true, data: rider });
});

// @desc   Go online/offline
// @route  PATCH /api/riders/me/availability
// @access Private (rider)
const setAvailability = asyncHandler(async (req, res) => {
  const rider = await Rider.findOne({ user: req.user._id });
  if (!rider) {
    res.status(404);
    throw new Error('Rider profile not found');
  }
  rider.isAvailable = !!req.body.isAvailable;
  await rider.save();
  res.json({ success: true, data: { isAvailable: rider.isAvailable } });
});

// @desc   Update location via REST (fallback; prefer the socket 'rider:location' event for live updates)
// @route  PATCH /api/riders/me/location
// @access Private (rider)
const updateLocation = asyncHandler(async (req, res) => {
  const { lng, lat } = req.body;
  const rider = await Rider.findOneAndUpdate(
    { user: req.user._id },
    { currentLocation: { type: 'Point', coordinates: [lng, lat] } },
    { new: true }
  );
  if (!rider) {
    res.status(404);
    throw new Error('Rider profile not found');
  }
  res.json({ success: true, data: rider.currentLocation });
});

module.exports = { getMyRiderProfile, setAvailability, updateLocation };

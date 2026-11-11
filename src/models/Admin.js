const mongoose = require('mongoose');

const adminSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
    },
    role: {
      type: String,
      enum: ['superadmin', 'finance', 'logistics', 'manager'],
      required: true,
    },
    // The superadmin who created this account (null for the superadmin itself)
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true },
);

// Database-level guarantee that only ONE superadmin can ever exist, even if
// two registration requests race each other.
adminSchema.index(
  { role: 1 },
  { unique: true, partialFilterExpression: { role: 'superadmin' } },
);

module.exports = mongoose.model('Admin', adminSchema);
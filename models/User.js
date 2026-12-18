const mongoose = require('mongoose');

const userSchema = new mongoose.Schema({
  tenantId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Tenant',
    // Required unless role is super_admin
    required: function () { return this.role !== 'super_admin'; }
  },
  name: { type: String, required: true, trim: true },
  fullName: { type: String, trim: true },
  username: { type: String, trim: true },
  email: { type: String, required: true, unique: true, trim: true },
  phone: { type: String, trim: true, unique: true, sparse: true },
  password: { type: String, required: true },
  role: {
    type: String,
    enum: ['super_admin', 'admin', 'manager', 'cashier', 'chef', 'waiter', 'staff', 'kitchen', 'custom'],
    default: 'staff',
    lowercase: true,
    trim: true
  },
  designation: { type: String, trim: true },
  status: {
    type: String,
    enum: ['active', 'inactive', 'suspended'],
    default: 'active'
  },
  permissions: { type: mongoose.Schema.Types.Mixed }, // Can be Array of strings or Map/Object of boolean flags
  profileImage: { type: String }, // Admin profile picture
  lastLogin: { type: Date },
  resetPasswordToken: { type: String },
  resetPasswordExpires: { type: Date },
  loginOtp: { type: String },
  loginOtpExpiresAt: { type: Date },
  loginOtpAttempts: { type: Number, default: 0 },
  fcmTokens: { type: [String], default: [] },
  createdAt: { type: Date, default: Date.now }
});

// Compound index for role filtering within tenant
userSchema.index({ tenantId: 1, role: 1 });

module.exports = mongoose.model('User', userSchema);
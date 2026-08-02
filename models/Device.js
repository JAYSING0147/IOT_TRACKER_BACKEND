const mongoose = require('mongoose');

const deviceSchema = new mongoose.Schema({
  deviceId: {
    type: String,
    required: true,
    unique: true
  },
  status: {
    type: String,
    enum: ['ACTIVE', 'OFFLINE'],
    default: 'OFFLINE'
  },
  lastSeen: {
    type: Date,
    default: Date.now
  },
  // --- NEW SUBSCRIPTION FIELDS ---
  expiresAt: { 
    type: Date, 
    default: () => new Date(Date.now() + 2 * 365 * 24 * 60 * 60 * 1000) // Default: 2 years from now
  },
  subscriptionStatus: { 
    type: String, 
    enum: ['ACTIVE', 'EXPIRED'], 
    default: 'ACTIVE' 
  }
}, { timestamps: true });

module.exports = mongoose.model('Device', deviceSchema);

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
    default: null // Timer doesn't start until activated by the Android app
  },
  subscriptionStatus: { 
    type: String, 
    enum: ['PENDING', 'ACTIVE', 'EXPIRED'], 
    default: 'PENDING' // Test SIMs remain PENDING and are ignored by the expiration sweeper
  },
  stopSent: {
    type: Boolean,
    default: false // Tracks whether retained STOP was successfully published to the broker
  },
  // --- NEW SECURITY FIELDS ---
  ownerMobile: {
    type: String,
    default: '' // Empty means no one has claimed it yet
  }
}, { timestamps: true });

module.exports = mongoose.model('Device', deviceSchema);

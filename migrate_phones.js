require('dotenv').config();
const mongoose = require('mongoose');
const https = require('https');
const Device = require('./models/Device');

const CSV_URL = 'https://docs.google.com/spreadsheets/d/1LWihDKIuZjkS_ztKGk1zxqQQoE6Thhymg4INJETYgPU/export?format=csv';

async function migrate() {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log('Connected to MongoDB');
    console.log('Fetching Google Sheet...');

    https.get(CSV_URL, (res) => {
      // Google Sheets returns a 307 redirect for exports
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        https.get(res.headers.location, handleResponse);
      } else {
        handleResponse(res);
      }
    });
    
    function handleResponse(res) {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', async () => {
        console.log('Parsing CSV Data...');
        const rows = data.split('\n');
        const headers = rows[0].split(',');
        
        // Find column indices
        const deviceIdIdx = headers.findIndex(h => h.trim() === 'Device ID');
        let phoneIdx = headers.findIndex(h => h.trim().includes('Phone') || h.trim().includes('Contact'));
        
        let updatedCount = 0;
        
        for (let i = 1; i < rows.length; i++) {
          const rawRow = rows[i];
          if (!rawRow.trim()) continue;
          
          // Split by comma but ignore commas inside quotes
          const cols = [];
          let cur = '';
          let inQuote = false;
          for (let j = 0; j < rawRow.length; j++) {
            if (rawRow[j] === '"') inQuote = !inQuote;
            else if (rawRow[j] === ',' && !inQuote) {
              cols.push(cur);
              cur = '';
            } else {
              cur += rawRow[j];
            }
          }
          cols.push(cur);
          
          const deviceId = cols[deviceIdIdx]?.trim();
          let phone = cols[phoneIdx]?.trim();
          
          if (phone) {
            // Keep only digits (strip out spaces, dashes, + signs)
            phone = phone.replace(/\D/g, '');
            // If it has country code like 919876543210, grab the last 10 digits
            if (phone.length >= 10) {
              phone = phone.slice(-10);
            }
          }

          if (deviceId && phone && phone.length === 10) {
            const result = await Device.updateOne(
              { deviceId: deviceId },
              { $set: { ownerMobile: phone } }
            );
            if (result.modifiedCount > 0) {
              console.log(`Updated ${deviceId} with phone ${phone}`);
              updatedCount++;
            }
          }
        }
        
        console.log(`Migration Complete! Successfully backfilled ${updatedCount} old devices with their owner phone numbers.`);
        process.exit(0);
      });
    }
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}

migrate();

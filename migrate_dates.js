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
        const timestampIdx = headers.findIndex(h => h.trim() === 'Timestamp');
        
        if (deviceIdIdx === -1 || timestampIdx === -1) {
          console.error("Could not find 'Device ID' or 'Timestamp' columns in the CSV.");
          process.exit(1);
        }

        let updatedCount = 0;
        const processedDevices = new Set(); // Keep track of processed devices to ONLY use the first row
        
        for (let i = 1; i < rows.length; i++) {
          const rawRow = rows[i];
          if (!rawRow.trim()) continue;
          
          // Simple CSV split (handling commas inside quotes)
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
          const timestampStr = cols[timestampIdx]?.trim(); // e.g., "16/03/2026 17:11:49"
          
          if (!deviceId || !timestampStr) continue;

          // Only process the FIRST occurrence of a device (the original owner/registration date)
          if (processedDevices.has(deviceId)) {
            continue;
          }
          processedDevices.add(deviceId);

          try {
            // Parse DD/MM/YYYY format
            const datePart = timestampStr.split(' ')[0]; // "16/03/2026"
            const dateParts = datePart.split('/');
            
            if (dateParts.length === 3) {
              const day = parseInt(dateParts[0], 10);
              const month = parseInt(dateParts[1], 10) - 1; // Months are 0-indexed in JS Date
              const year = parseInt(dateParts[2], 10);
              
              // Create the exact registration date
              const registrationDate = new Date(year, month, day);
              
              // Add exactly 2 years to get the Expiration Date
              const expiresAt = new Date(registrationDate);
              expiresAt.setFullYear(expiresAt.getFullYear() + 2);

              // Update the device in the database
              const result = await Device.updateOne(
                { deviceId: deviceId },
                { $set: { expiresAt: expiresAt } }
              );
              
              if (result.modifiedCount > 0) {
                console.log(`Updated ${deviceId}: Registration Date (${datePart}) -> Expiry Date (${expiresAt.toLocaleDateString()})`);
                updatedCount++;
              }
            }
          } catch (err) {
            console.error(`Failed to parse date for device ${deviceId}: ${timestampStr}`);
          }
        }
        
        console.log(`\nMigration Complete! Successfully updated the Expiry Date for ${updatedCount} original devices.`);
        process.exit(0);
      });
    }
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
}

migrate();

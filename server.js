const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const cors = require('cors');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  setHeaders: (res, path) => {
    if (path.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
}));

// Database Setup: PostgreSQL via pg (falls back to memory if DATABASE_URL not set)
const { Pool } = require('pg');
let pool = null;

if (process.env.DATABASE_URL) {
  const isInternalUrl = process.env.DATABASE_URL.includes('.render.com') || process.env.DATABASE_URL.includes('@dpg-');
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: isInternalUrl ? false : { rejectUnauthorized: false }
  });

  pool.connect((err, client, release) => {
    if (err) {
      console.error('⚠️ PostgreSQL connection error:', err.message);
    } else {
      console.log('✅ Connected to PostgreSQL Database on Render');
      release();
      initDb();
    }
  });
} else {
  console.log('ℹ️ Running in-memory mode (No DATABASE_URL set)');
}

async function initDb() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id VARCHAR(100) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL,
        phone VARCHAR(50),
        password VARCHAR(255) NOT NULL,
        role VARCHAR(50) DEFAULT 'public',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS driver_profiles (
        user_id VARCHAR(100) PRIMARY KEY,
        name VARCHAR(255),
        phone VARCHAR(50),
        license VARCHAR(100),
        ambulance_number VARCHAR(100),
        hospital_name VARCHAR(255),
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS driver_verifications (
        user_id VARCHAR(100) PRIMARY KEY,
        user_email VARCHAR(255),
        name VARCHAR(255),
        phone VARCHAR(50),
        license VARCHAR(100),
        aadhar VARCHAR(100),
        ambulance_number VARCHAR(100),
        hospital_name VARCHAR(255),
        status VARCHAR(50) DEFAULT 'PENDING',
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        reviewed_at TIMESTAMP
      );
    `);

    // Pre-seed default test users if not present
    await pool.query(`
      INSERT INTO users (id, name, email, phone, password, role)
      VALUES 
        ('1', 'Ravi Kumar', 'driver@geoalert.com', '9876543210', 'password123', 'public'),
        ('2', 'Anita Sharma', 'public@geoalert.com', '9876543211', 'password123', 'public')
      ON CONFLICT (email) DO NOTHING;
    `);
    console.log('✅ Database tables initialized & test users ready');
  } catch (err) {
    console.error('⚠️ Error initializing database tables:', err.message);
  }
}

// In-Memory Database (Fallback)
const users = [
  { id: '1', name: 'Ravi Kumar', email: 'driver@geoalert.com', phone: '9876543210', password: 'password123', role: 'public' },
  { id: '2', name: 'Anita Sharma', email: 'public@geoalert.com', phone: '9876543211', password: 'password123', role: 'public' }
];

let driverProfiles = new Map();
let driverVerifications = new Map(); // In-memory fallback

let activeTrip = null; // { ambulanceId, destination, lat, lng, radius, status }
const clients = new Map(); // ws -> { role, userId, lat, lng, accuracy, notified, isAlive }

function getDistanceMeters(lat1, lon1, lat2, lon2) {
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
  const R = 6371000; // Earth's radius in meters
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

app.get('/health', (req, res) => res.send('OK'));

// REST Auth
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Missing email or password.' });

  try {
    if (pool) {
      const result = await pool.query(
        'SELECT * FROM users WHERE LOWER(email) = LOWER($1) AND password = $2',
        [email.trim(), password]
      );
      if (result.rows.length === 0) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }
      return res.json({ user: result.rows[0] });
    }
  } catch (err) {
    console.error('DB Login error:', err.message);
  }

  // Fallback to in-memory
  const user = users.find(u => u.email.toLowerCase() === email.toLowerCase() && u.password === password);
  if (!user) return res.status(401).json({ error: 'Invalid email or password.' });
  res.json({ user });
});

app.post('/api/auth/register', async (req, res) => {
  const { name, email, phone, password } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'Missing required fields.' });

  const cleanEmail = email.trim().toLowerCase();

  try {
    if (pool) {
      const existing = await pool.query('SELECT id FROM users WHERE LOWER(email) = $1', [cleanEmail]);
      if (existing.rows.length > 0) {
        return res.status(409).json({ error: 'Email already registered.' });
      }

      const id = Date.now().toString();
      const insert = await pool.query(
        'INSERT INTO users (id, name, email, phone, password, role) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        [id, name.trim(), cleanEmail, phone ? phone.trim() : '', password, 'public']
      );
      return res.status(201).json({ user: insert.rows[0] });
    }
  } catch (err) {
    console.error('DB Register error:', err.message);
  }

  // Fallback to in-memory
  if (users.find(u => u.email.toLowerCase() === cleanEmail)) {
    return res.status(409).json({ error: 'Email already registered.' });
  }

  const newUser = { id: Date.now().toString(), name: name.trim(), email: cleanEmail, phone: phone || '', password, role: 'public' };
  users.push(newUser);
  res.status(201).json({ user: newUser });
});

// Driver Profile
app.post('/api/driver/profile', async (req, res) => {
  const { userId, name, phone, license, ambulanceNumber, hospitalName } = req.body;
  const profileKey = userId || 'default';
  const profile = { userId: profileKey, name, phone, license, ambulanceNumber, hospitalName };

  try {
    if (pool) {
      await pool.query(`
        INSERT INTO driver_profiles (user_id, name, phone, license, ambulance_number, hospital_name, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
        ON CONFLICT (user_id) DO UPDATE SET
          name = EXCLUDED.name,
          phone = EXCLUDED.phone,
          license = EXCLUDED.license,
          ambulance_number = EXCLUDED.ambulance_number,
          hospital_name = EXCLUDED.hospital_name,
          updated_at = CURRENT_TIMESTAMP;
      `, [profileKey, name, phone, license, ambulanceNumber, hospitalName]);
    }
  } catch (err) {
    console.error('DB Profile error:', err.message);
  }

  driverProfiles.set(profileKey, profile);
  res.json({ success: true, profile });
});

// Driver Verification: Submit documents
app.post('/api/driver/apply-verification', async (req, res) => {
  const { userId, userEmail, name, phone, license, aadhar, ambulanceNumber, hospitalName } = req.body;
  if (!userId || !license || !aadhar || !ambulanceNumber || !hospitalName) {
    return res.status(400).json({ error: 'Please provide Driving License, Aadhar, Ambulance Vehicle #, and Hospital.' });
  }

  const application = {
    userId,
    userEmail: userEmail || '',
    name: name || '',
    phone: phone || '',
    license: license.trim(),
    aadhar: aadhar.trim(),
    ambulanceNumber: ambulanceNumber.trim(),
    hospitalName: hospitalName.trim(),
    status: 'PENDING',
    appliedAt: new Date().toISOString()
  };

  try {
    if (pool) {
      await pool.query(`
        INSERT INTO driver_verifications (user_id, user_email, name, phone, license, aadhar, ambulance_number, hospital_name, status, applied_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', CURRENT_TIMESTAMP)
        ON CONFLICT (user_id) DO UPDATE SET
          user_email = EXCLUDED.user_email,
          name = EXCLUDED.name,
          phone = EXCLUDED.phone,
          license = EXCLUDED.license,
          aadhar = EXCLUDED.aadhar,
          ambulance_number = EXCLUDED.ambulance_number,
          hospital_name = EXCLUDED.hospital_name,
          status = 'PENDING',
          applied_at = CURRENT_TIMESTAMP;
      `, [userId, userEmail, name, phone, license, aadhar, ambulanceNumber, hospitalName]);
    }
  } catch (err) {
    console.error('DB Apply Verification error:', err.message);
  }

  driverVerifications.set(userId, application);
  res.json({ success: true, message: 'Application submitted for Admin review!', status: 'PENDING' });
});

// Driver Verification: Check status
app.get('/api/driver/verification-status/:userId', async (req, res) => {
  const { userId } = req.params;
  try {
    if (pool) {
      const result = await pool.query('SELECT * FROM driver_verifications WHERE user_id = $1', [userId]);
      if (result.rows.length > 0) {
        return res.json({ status: result.rows[0].status, details: result.rows[0] });
      }
    }
  } catch (err) {
    console.error('DB Status error:', err.message);
  }

  const appObj = driverVerifications.get(userId);
  if (appObj) {
    return res.json({ status: appObj.status, details: appObj });
  }
  return res.json({ status: 'NOT_APPLIED' });
});

// Admin API: Approve or Reject driver
app.post('/api/admin/verify-driver', async (req, res) => {
  const { userId, status } = req.body; // status: 'APPROVED' or 'REJECTED'
  if (!userId || !['APPROVED', 'REJECTED'].includes(status)) {
    return res.status(400).json({ error: 'Invalid parameters.' });
  }

  try {
    if (pool) {
      await pool.query('UPDATE driver_verifications SET status = $1, reviewed_at = CURRENT_TIMESTAMP WHERE user_id = $2', [status, userId]);
      if (status === 'APPROVED') {
        // Also ensure user role is marked as ambulance and profile is updated
        await pool.query("UPDATE users SET role = 'ambulance' WHERE id = $1", [userId]);
        const verif = await pool.query('SELECT * FROM driver_verifications WHERE user_id = $1', [userId]);
        if (verif.rows.length > 0) {
          const v = verif.rows[0];
          await pool.query(`
            INSERT INTO driver_profiles (user_id, name, phone, license, ambulance_number, hospital_name, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
            ON CONFLICT (user_id) DO UPDATE SET
              name = EXCLUDED.name,
              phone = EXCLUDED.phone,
              license = EXCLUDED.license,
              ambulance_number = EXCLUDED.ambulance_number,
              hospital_name = EXCLUDED.hospital_name,
              updated_at = CURRENT_TIMESTAMP;
          `, [userId, v.name, v.phone, v.license, v.ambulance_number, v.hospital_name]);
        }
      }
    }
  } catch (err) {
    console.error('DB Admin Verify error:', err.message);
  }

  const appObj = driverVerifications.get(userId);
  if (appObj) {
    appObj.status = status;
    driverVerifications.set(userId, appObj);
  }
  res.json({ success: true, status });
});

// Admin Dashboard: View database records directly in browser
app.get('/admin', async (req, res) => {
  let userList = [];
  let driverList = [];
  let verifList = [];
  let dbStatus = 'In-Memory (Fallback)';

  try {
    if (pool) {
      dbStatus = 'PostgreSQL Connected ✅';
      const uRes = await pool.query('SELECT id, name, email, phone, role, created_at FROM users ORDER BY created_at DESC');
      userList = uRes.rows;
      const dRes = await pool.query('SELECT * FROM driver_profiles ORDER BY updated_at DESC');
      driverList = dRes.rows;
      const vRes = await pool.query('SELECT * FROM driver_verifications ORDER BY applied_at DESC');
      verifList = vRes.rows;
    } else {
      userList = users.map(u => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role, created_at: 'In-Memory' }));
      driverProfiles.forEach((v) => driverList.push(v));
      driverVerifications.forEach((v) => verifList.push(v));
    }
  } catch (err) {
    dbStatus = 'Error reading DB: ' + err.message;
  }

  const html = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <title>AmboAlert — Admin & Verification Dashboard</title>
      <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #0B1220; color: #E7ECF3; padding: 24px; }
        h1, h2 { color: #fff; }
        .badge { background: #17233A; border: 1px solid #35D07F; color: #35D07F; padding: 6px 14px; border-radius: 20px; font-weight: bold; display: inline-block; }
        table { width: 100%; border-collapse: collapse; margin-top: 12px; margin-bottom: 30px; background: #121B2E; border-radius: 12px; overflow: hidden; }
        th, td { padding: 12px 16px; text-align: left; border-bottom: 1px solid #2A3752; }
        th { background: #17233A; color: #93A1BE; font-size: 13px; text-transform: uppercase; }
        tr:hover { background: #1c2b47; }
        .btn-approve { background: #35D07F; color: #0B1220; border: none; padding: 6px 14px; border-radius: 6px; font-weight: 800; cursor: pointer; }
        .btn-reject { background: #FF4757; color: white; border: none; padding: 6px 14px; border-radius: 6px; font-weight: 800; cursor: pointer; margin-left: 6px; }
        .status-badge { padding: 4px 10px; border-radius: 20px; font-size: 12px; font-weight: bold; }
        .status-pending { background: rgba(255,176,32,.2); color: #FFB020; border: 1px solid #FFB020; }
        .status-approved { background: rgba(53,208,127,.2); color: #35D07F; border: 1px solid #35D07F; }
        .status-rejected { background: rgba(255,71,87,.2); color: #FF4757; border: 1px solid #FF4757; }
        .refresh-btn { background: #FF4757; color: white; border: none; padding: 10px 18px; border-radius: 8px; font-weight: bold; cursor: pointer; text-decoration: none; }
      </style>
    </head>
    <body>
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px;">
        <div>
          <h1 style="margin: 0 0 8px 0;">🚑 AmboAlert Admin Dashboard</h1>
          <div class="badge">Status: ${dbStatus}</div>
        </div>
        <a href="/admin" class="refresh-btn">🔄 Refresh Data</a>
      </div>

      <h2>🪪 Driver Verification Requests (${verifList.length})</h2>
      <p style="color: #93A1BE; font-size: 13px; margin-top: -6px;">Review submitted Driving License and Aadhar details. Approve or Reject access to the Ambulance Driver Dashboard.</p>
      <table>
        <thead>
          <tr>
            <th>Driver Name</th>
            <th>Email / Phone</th>
            <th>Driving License</th>
            <th>Aadhar ID</th>
            <th>Vehicle #</th>
            <th>Hospital</th>
            <th>Status</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          ${verifList.length === 0 ? '<tr><td colspan="8" style="text-align:center; color:#93A1BE;">No verification requests submitted yet.</td></tr>' : 
            verifList.map(v => {
              const uId = v.user_id || v.userId;
              const status = (v.status || 'PENDING').toUpperCase();
              let badgeCls = status === 'APPROVED' ? 'status-approved' : (status === 'REJECTED' ? 'status-rejected' : 'status-pending');
              return `
              <tr>
                <td><b>${v.name || '—'}</b></td>
                <td>${v.user_email || v.userEmail || '—'}<br><small style="color:#93A1BE;">${v.phone || '—'}</small></td>
                <td><code>${v.license || '—'}</code></td>
                <td><code>${v.aadhar || '—'}</code></td>
                <td><b>${v.ambulance_number || v.ambulanceNumber || '—'}</b></td>
                <td>${v.hospital_name || v.hospitalName || '—'}</td>
                <td><span class="status-badge ${badgeCls}">${status}</span></td>
                <td>
                  ${status === 'PENDING' ? `
                    <button class="btn-approve" onclick="verifyDriver('${uId}', 'APPROVED')">✅ Approve</button>
                    <button class="btn-reject" onclick="verifyDriver('${uId}', 'REJECTED')">❌ Reject</button>
                  ` : `
                    <button style="background:none; border:1px solid #2A3752; color:#93A1BE; padding:5px 10px; border-radius:6px; cursor:pointer;" onclick="verifyDriver('${uId}', '${status === 'APPROVED' ? 'REJECTED' : 'APPROVED'}')">
                      Switch to ${status === 'APPROVED' ? 'Reject' : 'Approve'}
                    </button>
                  `}
                </td>
              </tr>
              `;
            }).join('')}
        </tbody>
      </table>

      <h2>Registered Users (${userList.length})</h2>
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>Name</th>
            <th>Email</th>
            <th>Phone</th>
            <th>Role</th>
            <th>Registered At</th>
          </tr>
        </thead>
        <tbody>
          ${userList.length === 0 ? '<tr><td colspan="6" style="text-align:center; color:#93A1BE;">No users found</td></tr>' : 
            userList.map(u => `
              <tr>
                <td>${u.id}</td>
                <td><b>${u.name}</b></td>
                <td>${u.email}</td>
                <td>${u.phone || '—'}</td>
                <td><span style="color:${u.role === 'ambulance' ? '#FF4757' : '#35D07F'}; font-weight:bold;">${u.role}</span></td>
                <td>${u.created_at}</td>
              </tr>
            `).join('')}
        </tbody>
      </table>

      <h2>Active Driver Profiles (${driverList.length})</h2>
      <table>
        <thead>
          <tr>
            <th>User ID</th>
            <th>Driver Name</th>
            <th>Phone</th>
            <th>License</th>
            <th>Ambulance #</th>
            <th>Hospital</th>
          </tr>
        </thead>
        <tbody>
          ${driverList.length === 0 ? '<tr><td colspan="6" style="text-align:center; color:#93A1BE;">No driver profiles found</td></tr>' : 
            driverList.map(d => `
              <tr>
                <td>${d.user_id}</td>
                <td><b>${d.name || '—'}</b></td>
                <td>${d.phone || '—'}</td>
                <td>${d.license || '—'}</td>
                <td><b>${d.ambulance_number || '—'}</b></td>
                <td>${d.hospital_name || '—'}</td>
              </tr>
            `).join('')}
        </tbody>
      </table>

      <script>
        async function verifyDriver(userId, status) {
          if (!confirm('Are you sure you want to ' + status + ' this driver?')) return;
          try {
            const res = await fetch('/api/admin/verify-driver', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ userId, status })
            });
            const data = await res.json();
            if (data.success) {
              window.location.reload();
            } else {
              alert(data.error || 'Failed to update status');
            }
          } catch(e) {
            alert(e.message);
          }
        }
      </script>
    </body>
    </html>
  `;
  res.send(html);
});

// Trip Controls
app.post('/api/emergency/start', (req, res) => {
  const { ambulanceId = 'AMB-107', destination = 'Govt. General Hospital', lat, lng, radius = 20, accuracy = 40 } = req.body;
  
  activeTrip = {
    ambulanceId,
    destination,
    lat: lat != null ? Number(lat) : null,
    lng: lng != null ? Number(lng) : null,
    radius: Number(radius) || 20,
    driverAccuracy: Number(accuracy) || 40,
    status: 'ACTIVE'
  };

  broadcast({ type: 'AMBULANCE_TRIP_STARTED', trip: activeTrip });
  checkGeofence();
  res.json({ success: true, trip: activeTrip });
});

app.post('/api/emergency/stop', (req, res) => {
  stopEmergency();
  res.json({ success: true });
});

function stopEmergency() {
  activeTrip = null;
  clients.forEach(c => (c.notified = false));
  broadcast({ type: 'AMBULANCE_TRIP_STOPPED' });
}

function broadcast(msgObj) {
  const payload = JSON.stringify(msgObj);
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      try { client.send(payload); } catch (e) {}
    }
  });
}

// Precision & Accuracy-Aware Geofence Engine
// Real-world mobile GPS sensors have an error radius (typically ±15m to ±50m).
// When two phones are side by side in a room or street, their reported coordinates
// can measure 40-80m apart due to satellite jitter.
// We use a spatial confidence interval + dynamic accuracy buffer so nearby devices
// trigger alerts reliably while preventing false positives from distant ambulances.
function checkGeofence() {
  if (!activeTrip || activeTrip.lat == null || activeTrip.lng == null) return;

  const baseThresholdMeters = activeTrip.radius || 20;
  // Driver's GPS accuracy (default 40m if unknown)
  const driverAccuracy = activeTrip.driverAccuracy != null ? activeTrip.driverAccuracy : 40;

  let nearestCitizenDistance = 999999;
  let citizenFound = false;

  clients.forEach((clientInfo, clientWs) => {
    // Deliver alert to all non-ambulance clients (every user is a public listener by default)
    const isCitizenOrListener = clientInfo.role !== 'ambulance';
    if (isCitizenOrListener && clientInfo.lat != null && clientInfo.lng != null) {
      const distance = getDistanceMeters(activeTrip.lat, activeTrip.lng, clientInfo.lat, clientInfo.lng);
      if (distance == null) return;

      const roundedMeters = Math.max(1, Math.round(distance));

      const citizenAccuracy = clientInfo.accuracy != null ? clientInfo.accuracy : 40;
      
      // Clean accuracies (clamp to reject extreme cell-tower jumps while honoring real hardware GPS)
      const cleanDriverAcc = Math.min(Math.max(5, driverAccuracy), 80);
      const cleanCitizenAcc = Math.min(Math.max(5, citizenAccuracy), 80);
      const totalUncertainty = cleanDriverAcc + cleanCitizenAcc;

      // Minimum probable physical distance between the two phones (spatial confidence interval):
      const minProbableDistance = Math.max(0, roundedMeters - (totalUncertainty * 0.75));

      // Dynamic effective threshold: base threshold + uncertainty buffer
      const accuracyBuffer = Math.min(totalUncertainty, 100);
      const effectiveThreshold = baseThresholdMeters + accuracyBuffer;

      // Alert triggers if measured distance is within effectiveThreshold OR minProbableDistance is within baseThreshold
      const isInside = (roundedMeters <= effectiveThreshold) || (minProbableDistance <= baseThresholdMeters);

      if (roundedMeters < nearestCitizenDistance) {
        nearestCitizenDistance = roundedMeters;
        citizenFound = true;
      }

      if (clientWs.readyState === WebSocket.OPEN) {
        try {
          clientWs.send(JSON.stringify({
            type: 'LIVE_RADAR_UPDATE',
            meters: roundedMeters,
            threshold: baseThresholdMeters,
            effectiveThreshold: Math.round(effectiveThreshold),
            minProbableDistance: Math.round(minProbableDistance),
            isInside,
            ambulanceId: activeTrip.ambulanceId,
            destination: activeTrip.destination
          }));
        } catch (e) {}
      }

      if (isInside) {
        if (!clientInfo.notified) {
          clientInfo.notified = true;
          if (clientWs.readyState === WebSocket.OPEN) {
            try {
              clientWs.send(JSON.stringify({
                type: 'GEOFENCE_ALERT_TRIGGER',
                ambulanceId: activeTrip.ambulanceId,
                destination: activeTrip.destination,
                meters: roundedMeters,
                threshold: baseThresholdMeters,
                effectiveThreshold: Math.round(effectiveThreshold)
              }));
            } catch (e) {}
          }
        }
      } else {
        if (clientInfo.notified) {
          clientInfo.notified = false;
          if (clientWs.readyState === WebSocket.OPEN) {
            try {
              clientWs.send(JSON.stringify({
                type: 'AMBULANCE_OUT_OF_RANGE',
                meters: roundedMeters,
                threshold: baseThresholdMeters
              }));
            } catch (e) {}
          }
        }
      }
    }
  });

  if (citizenFound) {
    clients.forEach((c, ws) => {
      if (c.role === 'ambulance' && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({
            type: 'DRIVER_RADAR_UPDATE',
            meters: nearestCitizenDistance,
            threshold: baseThresholdMeters
          }));
        } catch (e) {}
      }
    });
  }
}

// 25s Heartbeat
const heartbeatInterval = setInterval(() => {
  wss.clients.forEach(ws => {
    const client = clients.get(ws);
    if (!client) return;
    if (client.isAlive === false) return ws.terminate();
    client.isAlive = false;
    try { ws.ping(); } catch (e) {}
  });
}, 25000);

wss.on('close', () => clearInterval(heartbeatInterval));

// WebSocket
wss.on('connection', (ws) => {
  // BY DEFAULT: Every user/device connects as 'public' listener (receives alerts)
  clients.set(ws, { role: 'public', lat: null, lng: null, accuracy: 40, notified: false, isAlive: true });

  ws.on('pong', () => {
    const client = clients.get(ws);
    if (client) client.isAlive = true;
  });

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);
      const client = clients.get(ws);
      if (client) client.isAlive = true;

      if (data.type === 'HEARTBEAT') return;

      // When user enters a role screen or registers client state
      if (data.type === 'REGISTER_CLIENT') {
        if (client) {
          client.role = data.role || 'public';
          client.userId = data.userId;
          if (data.lat != null && data.lng != null) {
            client.lat = Number(data.lat);
            client.lng = Number(data.lng);
          }
        }
        checkGeofence();
      }

      // Revert to public role when leaving or unregistering
      if (data.type === 'UNREGISTER_ROLE') {
        if (client) {
          client.role = 'public';
          client.notified = false;
        }
      }

      if (data.type === 'LOCATION_UPDATE') {
        if (client && data.lat != null && data.lng != null) {
          client.lat = Number(data.lat);
          client.lng = Number(data.lng);
          // Store device GPS accuracy (meters). Default 40 if not provided.
          if (data.accuracy != null) client.accuracy = Number(data.accuracy);
        }

        if (client && client.role === 'ambulance' && activeTrip) {
          activeTrip.lat = Number(data.lat);
          activeTrip.lng = Number(data.lng);
          // Track driver's GPS accuracy on the trip too
          if (data.accuracy != null) activeTrip.driverAccuracy = Number(data.accuracy);
        }
        checkGeofence();
      }

      if (data.type === 'AMBULANCE_START_TRIP') {
        activeTrip = {
          ambulanceId: data.ambulanceId || 'AMB-107',
          destination: data.destination || 'Govt. General Hospital',
          lat: data.lat != null ? Number(data.lat) : null,
          lng: data.lng != null ? Number(data.lng) : null,
          radius: Number(data.radius) || 20,
          driverAccuracy: data.accuracy != null ? Number(data.accuracy) : (client && client.accuracy != null ? client.accuracy : 40),
          status: 'ACTIVE'
        };
        broadcast({ type: 'AMBULANCE_TRIP_STARTED', trip: activeTrip });
        checkGeofence();
      }

      if (data.type === 'AMBULANCE_STOP_TRIP') {
        stopEmergency();
      }

      if (data.type === 'USER_ACKNOWLEDGED') {
        if (client) client.notified = true;
      }
    } catch (e) {
      console.error(e);
    }
  });

  ws.on('close', () => clients.delete(ws));
});

server.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(` 🚨 AmboAlert Server running on port ${PORT}`);
  console.log(`====================================================`);
});
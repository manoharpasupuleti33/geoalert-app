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
app.use(express.static(path.join(__dirname, 'public')));

// In-Memory Database
const users = [
  { id: '1', name: 'Ravi Kumar', email: 'driver@geoalert.com', phone: '9876543210', password: 'password123', role: 'ambulance' },
  { id: '2', name: 'Anita Sharma', email: 'public@geoalert.com', phone: '9876543211', password: 'password123', role: 'public' }
];

let driverProfiles = new Map();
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
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body;
  const user = users.find(u => u.email.toLowerCase() === email.toLowerCase() && u.password === password);
  if (!user) return res.status(401).json({ error: 'Invalid email or password.' });
  res.json({ user });
});

app.post('/api/auth/register', (req, res) => {
  const { name, email, phone, password } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'Missing required fields.' });

  if (users.find(u => u.email.toLowerCase() === email.toLowerCase())) {
    return res.status(409).json({ error: 'Email already registered.' });
  }

  const newUser = { id: Date.now().toString(), name, email, phone: phone || '', password, role: 'public' };
  users.push(newUser);
  res.status(201).json({ user: newUser });
});

// Driver Profile
app.post('/api/driver/profile', (req, res) => {
  const { userId, name, phone, license, ambulanceNumber, hospitalName } = req.body;
  const profile = { userId, name, phone, license, ambulanceNumber, hospitalName };
  driverProfiles.set(userId || 'default', profile);
  res.json({ success: true, profile });
});

// Trip Controls
app.post('/api/emergency/start', (req, res) => {
  const { ambulanceId = 'AMB-107', destination = 'Govt. General Hospital', lat, lng, radius = 20 } = req.body;
  
  activeTrip = {
    ambulanceId,
    destination,
    lat: lat != null ? Number(lat) : null,
    lng: lng != null ? Number(lng) : null,
    radius: Number(radius) || 20,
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

// Accuracy-aware Geofence Engine
// Key fix: when GPS accuracy is ±30m on each device, two devices "beside each other"
// can still measure 30-60m apart. We expand the effective threshold by the combined
// GPS error of BOTH devices to fire the alert at the correct time.
function checkGeofence() {
  if (!activeTrip || activeTrip.lat == null || activeTrip.lng == null) return;

  const baseThresholdMeters = activeTrip.radius || 20;
  // Driver's GPS accuracy (default 50m if unknown)
  const driverAccuracy = activeTrip.driverAccuracy != null ? activeTrip.driverAccuracy : 50;

  let nearestCitizenDistance = 999999;
  let citizenFound = false;

  clients.forEach((clientInfo, clientWs) => {
    // STRICT CHECK: Must be actively in 'public' role
    if (clientInfo.role === 'public' && clientInfo.lat != null && clientInfo.lng != null) {
      const distance = getDistanceMeters(activeTrip.lat, activeTrip.lng, clientInfo.lat, clientInfo.lng);
      if (distance == null) return;

      const roundedMeters = Math.max(1, Math.round(distance));

      // Accuracy-aware effective threshold:
      // Expand by citizen's GPS accuracy + driver's GPS accuracy (capped at 50m combined)
      const citizenAccuracy = clientInfo.accuracy != null ? clientInfo.accuracy : 50;
      const accuracyBuffer = Math.min(citizenAccuracy + driverAccuracy, 50); // max 50m buffer
      const effectiveThreshold = baseThresholdMeters + accuracyBuffer;

      const isInside = roundedMeters <= effectiveThreshold;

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
            effectiveThreshold,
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
                threshold: baseThresholdMeters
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
  // By default, every new connection starts as 'none' (NO ALERTS)
  clients.set(ws, { role: 'none', lat: null, lng: null, accuracy: 50, notified: false, isAlive: true });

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

      // When user enters a role screen
      if (data.type === 'REGISTER_CLIENT') {
        if (client) {
          client.role = data.role || 'none';
          client.userId = data.userId;
          if (data.lat != null && data.lng != null) {
            client.lat = Number(data.lat);
            client.lng = Number(data.lng);
          }
        }
        checkGeofence();
      }

      // FIX: When user leaves a role or logs out, immediately detach from alerts
      if (data.type === 'UNREGISTER_ROLE') {
        if (client) {
          client.role = 'none';
          client.notified = false;
        }
      }

      if (data.type === 'LOCATION_UPDATE') {
        if (client && data.lat != null && data.lng != null) {
          client.lat = Number(data.lat);
          client.lng = Number(data.lng);
          // Store device GPS accuracy (meters). Default 50 if not provided.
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
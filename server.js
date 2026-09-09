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
const clients = new Map(); // ws -> { role, userId, lat, lng, notified }

// Exact Haversine Distance in METERS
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

// Emergency Trip Start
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

// Emergency Trip Stop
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
    if (client.readyState === WebSocket.OPEN) client.send(payload);
  });
}

// Universal Geofence Engine (Calculates real distance for all citizens)
function checkGeofence() {
  if (!activeTrip || activeTrip.lat == null || activeTrip.lng == null) return;

  const thresholdMeters = activeTrip.radius || 20;

  clients.forEach((clientInfo, clientWs) => {
    if (clientInfo.role === 'public' && clientInfo.lat != null && clientInfo.lng != null) {
      const distance = getDistanceMeters(activeTrip.lat, activeTrip.lng, clientInfo.lat, clientInfo.lng);
      if (distance == null) return;

      const roundedMeters = Math.max(1, Math.round(distance));
      const isInside = roundedMeters <= thresholdMeters;

      // Always broadcast live radar distance so the citizen sees the distance live
      if (clientWs.readyState === WebSocket.OPEN) {
        clientWs.send(JSON.stringify({
          type: 'LIVE_RADAR_UPDATE',
          meters: roundedMeters,
          threshold: thresholdMeters,
          isInside,
          ambulanceId: activeTrip.ambulanceId,
          destination: activeTrip.destination
        }));
      }

      // Handle Alert State
      if (isInside) {
        if (!clientInfo.notified) {
          clientInfo.notified = true;
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({
              type: 'GEOFENCE_ALERT_TRIGGER',
              ambulanceId: activeTrip.ambulanceId,
              destination: activeTrip.destination,
              meters: roundedMeters,
              threshold: thresholdMeters
            }));
          }
        }
      } else {
        if (clientInfo.notified) {
          clientInfo.notified = false;
          if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(JSON.stringify({
              type: 'AMBULANCE_OUT_OF_RANGE',
              meters: roundedMeters,
              threshold: thresholdMeters
            }));
          }
        }
      }
    }
  });
}

// WebSocket Connection
wss.on('connection', (ws) => {
  clients.set(ws, { role: 'guest', lat: null, lng: null, notified: false });

  ws.on('message', (message) => {
    try {
      const data = JSON.parse(message);

      if (data.type === 'REGISTER_CLIENT') {
        const client = clients.get(ws);
        client.role = data.role;
        client.userId = data.userId;
        if (data.lat != null && data.lng != null) {
          client.lat = Number(data.lat);
          client.lng = Number(data.lng);
        }
        checkGeofence();
      }

      // Real-Time Hardware GPS Stream
      if (data.type === 'LOCATION_UPDATE') {
        const client = clients.get(ws);
        if (client && data.lat != null && data.lng != null) {
          client.lat = Number(data.lat);
          client.lng = Number(data.lng);
        }

        // If ambulance moves, update active trip coordinates
        if (client && client.role === 'ambulance' && activeTrip) {
          activeTrip.lat = Number(data.lat);
          activeTrip.lng = Number(data.lng);
        }
        checkGeofence();
      }

      // Ambulance start trip via WebSocket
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
        const client = clients.get(ws);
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
  console.log(` 🚨 GeoAlert Live Precision Server running on port ${PORT}`);
  console.log(`====================================================`);
});
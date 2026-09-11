const express = require('express');
const path = require('path');
const cors = require('cors');

const app = express();

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// In-Memory Database (shared during container lifetime)
const users = [
  { id: '1', name: 'Ravi Kumar', email: 'driver@geoalert.com', phone: '9876543210', password: 'password123', role: 'ambulance' },
  { id: '2', name: 'Anita Sharma', email: 'public@geoalert.com', phone: '9876543211', password: 'password123', role: 'public' }
];

let driverProfiles = new Map();
let currentEmergency = null; // { ambulanceId, destination, lat, lng, radius, status, updatedAt }

// REST Auth
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Email and password required.' });
  
  const user = users.find(u => u.email.toLowerCase() === email.toLowerCase() && u.password === password);
  if (!user) {
    // If not found in default list, allow demo login for convenience
    return res.status(401).json({ error: 'Invalid email or password.' });
  }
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
  
  currentEmergency = {
    ambulanceId,
    destination,
    lat: lat != null ? Number(lat) : null,
    lng: lng != null ? Number(lng) : null,
    radius: Number(radius) || 20,
    status: 'ACTIVE',
    updatedAt: Date.now()
  };
  
  res.json({ success: true, trip: currentEmergency });
});

// Emergency Location Update
app.post('/api/emergency/update', (req, res) => {
  const { lat, lng } = req.body;
  if (currentEmergency && lat != null && lng != null) {
    currentEmergency.lat = Number(lat);
    currentEmergency.lng = Number(lng);
    currentEmergency.updatedAt = Date.now();
  }
  res.json({ success: true, trip: currentEmergency });
});

// Emergency Trip Status / Heartbeat for Citizens
app.get('/api/emergency/status', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.json({
    active: !!currentEmergency && currentEmergency.status === 'ACTIVE',
    trip: currentEmergency,
    serverTime: Date.now()
  });
});

// Emergency Trip Stop
app.post('/api/emergency/stop', (req, res) => {
  currentEmergency = null;
  res.json({ success: true });
});

// Catch-all: serve index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

module.exports = app;

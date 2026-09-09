const express = require('express');
const path = require('path');
const cors = require('cors');

const app = express();

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// In-Memory Database
const users = [
  { id: '1', name: 'Ravi Kumar', email: 'driver@geoalert.com', phone: '9876543210', password: 'password123', role: 'ambulance' },
  { id: '2', name: 'Anita Sharma', email: 'public@geoalert.com', phone: '9876543211', password: 'password123', role: 'public' }
];

let driverProfiles = new Map();
let activeTrip = null;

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
    ambulanceId, destination,
    lat: lat != null ? Number(lat) : null,
    lng: lng != null ? Number(lng) : null,
    radius: Number(radius) || 20,
    status: 'ACTIVE'
  };
  res.json({ success: true, trip: activeTrip });
});

// Emergency Trip Stop
app.post('/api/emergency/stop', (req, res) => {
  activeTrip = null;
  res.json({ success: true });
});

// Serve index.html for all other routes
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

module.exports = app;

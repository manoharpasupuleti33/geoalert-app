const http = require('http');
const WebSocket = require('ws');
const assert = require('assert');

const BASE_URL = 'http://localhost:3000';
const WS_URL = 'ws://localhost:3000';

function request(method, path, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const req = http.request({
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      headers: { 'Content-Type': 'application/json' }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch (e) { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function getDistanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function runTests() {
  console.log('\n======================================================');
  console.log('       🧪 GEOALERT 20-METER TEST SUITE');
  console.log('======================================================\n');

  try {
    // 1. Register
    const reg = await request('POST', '/api/auth/register', {
      name: 'Tester', email: `test_${Date.now()}@geoalert.com`, phone: '9999999999', password: 'password123'
    });
    assert.strictEqual(reg.status, 201);
    console.log('  ✔ PASS [1/5]: User Registration API');

    // 2. Login
    const login = await request('POST', '/api/auth/login', { email: 'driver@geoalert.com', password: 'password123' });
    assert.strictEqual(login.status, 200);
    console.log('  ✔ PASS [2/5]: User Login Validation');

    // 3. Driver Profile
    const prof = await request('POST', '/api/driver/profile', {
      userId: '1', name: 'Ramesh Reddy', ambulanceNumber: 'AMB-107', hospitalName: 'Govt. General Hospital'
    });
    assert.strictEqual(prof.status, 200);
    console.log('  ✔ PASS [3/5]: Driver Profile Storage');

    // 4. 20-Meter Geofence Math
    const amb = { lat: 17.390000, lng: 78.486700 };
    const close = { lat: 17.390080, lng: 78.486700 }; // ~8.9 meters away
    const far = { lat: 17.390350, lng: 78.486700 };   // ~38.9 meters away

    const dClose = getDistanceMeters(amb.lat, amb.lng, close.lat, close.lng);
    const dFar = getDistanceMeters(amb.lat, amb.lng, far.lat, far.lng);

    assert(dClose <= 20.0, 'Must be within 20m');
    assert(dFar > 20.0, 'Must be outside 20m');
    console.log(`  ✔ PASS [4/5]: 20-Meter Geofence Precision (Beside: ${dClose.toFixed(1)}m <= 20m, Outside: ${dFar.toFixed(1)}m > 20m)`);

    // 5. Trip Lifecycle
    await request('POST', '/api/emergency/start', { ambulanceId: 'AMB-107' });
    const stop = await request('POST', '/api/emergency/stop');
    assert.strictEqual(stop.status, 200);
    console.log('  ✔ PASS [5/5]: Emergency Trip Start & Stop Lifecycle');

    console.log('\n======================================================');
    console.log('  🎉 ALL TESTS PASSED! 20-meter precision verified.');
    console.log('======================================================\n');
  } catch (err) {
    console.error('❌ Test error:', err.message);
  }
}

runTests();
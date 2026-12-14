const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const createDeltaHandler = require('../src/delta-handler');
const HADiscovery = require('../src/ha-discovery');
const SensorConverter = require('../src/sensor-converter');
const { homeassistant, sensors } = require('../app-config.json');

// Compact snapshot of 3b25573. Keep the literals independent of production
// ID helpers. Each row is [input, legacy device ID] or [path, value, legacy
// sensor IDs, optional replacement IDs for the changes listed in CHANGELOG].
const sources = [
  [{ $source: 'signalk_mqtt_import' }, 'n2k_src_signalk_mqtt_import'],
  [{ source: { src: 'signalk_mqtt_import', label: 'mqtt' } }, 'n2k_src_signalk_mqtt_import'],
];
for (const label of ['YD-NMEA2000-udp', 'n2k-output']) {
  for (const src of ['0', '3', '18', '25', '35', '43', '179']) {
    const source = { label, src, type: 'NMEA2000' };
    const $source = label + '.' + src;
    sources.push(
      [{ source, $source }, 'n2k_src_' + src],
      [{ source }, 'n2k_src_' + src],
      // HA rejected the dotted node in 1.4.0. It must have no replacement.
      [{ $source }, null],
    );
  }
}

const fix = { latitude: 47, longitude: -122 };
const missing = { latitude: null, longitude: null };
const paths = [
  ['', { name: 'Afterglow', mmsi: '367000000' }, ['_name', '_mmsi']],
  ['design.aisShipType', { id: 36, name: 'Sailing' }, ['design_aisShipType_id', 'design_aisShipType_name']],
  ['navigation.position', fix, ['navigation_position']],
  ['navigation.position', missing, ['navigation_position_latitude', 'navigation_position_longitude'], ['navigation_position']],
  ['navigation.position', { latitude: 0, longitude: 0 },
    ['navigation_position_latitude', 'navigation_position_longitude'], ['navigation_position']],
  ['navigation.anchor.position', fix, ['navigation_anchor_position']],
  ['navigation.attitude', { yaw: 0, pitch: 1, roll: 2 },
    ['navigation_attitude_yaw', 'navigation_attitude_pitch', 'navigation_attitude_roll']],
  ['navigation.gnss.positionDilution', 1.2, ['navigation_gnss_positionDilution']],
  ['navigation.gnss.satellitesInView', { count: 1, satellites: [{ id: 3 }] }, ['navigation_gnss_satellitesInView']],
  ['navigation.gnss.satellites', 8, ['navigation_gnss_satellites']],
  ['navigation.gnss.methodQuality', 'GNSS Fix', ['navigation_gnss_methodQuality']],
  ['navigation.speedOverGround', 0, ['navigation_speedOverGround']],
  ['navigation.courseOverGroundTrue', 1, ['navigation_courseOverGroundTrue']],
  ['navigation.headingMagnetic', 1, ['navigation_headingMagnetic']],
  ['navigation.datetime', '2026-12-13T12:00:00Z', ['navigation_datetime']],
  ['navigation.log', 0, ['navigation_log']],
  ['navigation.trip.log', 1, ['navigation_trip_log']],
  ['environment.wind.angleApparent', 1, ['environment_wind_angleApparent']],
  ['environment.wind.speedApparent', 5, ['environment_wind_speedApparent']],
  ['environment.water.temperature', 283, ['environment_water_temperature']],
  ['environment.depth.belowTransducer', 4, ['environment_depth_belowTransducer']],
  ['environment.outside.pressure', 101325, ['environment_outside_pressure']],
  ['electrical.batteries.0.voltage', 12, ['electrical_batteries_0_voltage']],
  ['electrical.batteries.*.voltage', 12, ['electrical_batteries_wildcard_voltage']],
  ['tanks.fuel.0.currentLevel', 0.5, ['tanks_fuel_0_currentLevel']],
  ['propulsion.port.revolutions', 0, ['propulsion_port_revolutions']],
  ['steering.rudderAngle', 0, ['steering_rudderAngle']],
  ['notifications.navigation.gnss', { state: 'normal', method: [] }, ['notifications_navigation_gnss']],
  ['sensors.gps.position', fix, ['sensors_gps_position'], ['sensors_gps_position_latitude', 'sensors_gps_position_longitude']],
];
for (const course of ['courseGreatCircle', 'courseRhumbline']) {
  const path = `navigation.${course}.nextPoint.position`;
  const id = `navigation_${course}_nextPoint_position`;
  const coords = [id + '_latitude', id + '_longitude'];
  paths.push(
    [path, fix, [id], [id, ...coords]],
    [path, missing, coords, [id, ...coords]],
    [path + '.latitude', 47, [coords[0]]],
    [path + '.longitude', -122, [coords[1]]],
  );
}

function snapshot(device, ids, rawMode) {
  if (!device) return [];
  return ids.map(id => ({
    topic: `homeassistant/sensor/${device}/${id}/config`,
    unique_id: `${device}_${id}${rawMode ? '_raw' : ''}`,
    state_topic: `homeassistant/sensor/${device}/${id}/state`,
    identifiers: [device],
  }));
}

test('discovery and published state topics match v1.4.0 (3b25573) except documented changes', async t => {
  t.mock.method(console, 'log', () => {});
  for (const rawMode of [false, true]) {
    const config = { homeassistant, sensors, rawMode };
    const converter = new SensorConverter(config);
    converter.fetchMeta = async () => ({});
    for (const [source, device] of sources) {
      for (const [path, value, legacy, expected = legacy] of paths) {
        // Isolate inputs so earlier discoveries cannot mask missing or extra IDs.
        const actual = [];
        const states = [];
        const client = new EventEmitter();
        client.connected = true;
        client.publish = (topic, payload) => {
          if (topic.endsWith('/state')) return states.push(topic);
          const { unique_id, state_topic, device: { identifiers } } = payload;
          actual.push({ topic, unique_id, state_topic, identifiers });
        };
        const handle = createDeltaHandler(client, new HADiscovery(config, client), converter);
        await handle({ updates: [{ ...source, values: [{ path, value }] }] });
        const baseline = snapshot(device, expected, rawMode);
        const context = JSON.stringify({ source, path, value, rawMode });
        assert.deepEqual(actual, baseline, context);
        assert.deepEqual(states, baseline.map(c => c.state_topic), context);
      }
    }
  }
});

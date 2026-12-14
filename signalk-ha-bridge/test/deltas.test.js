const test = require('node:test');
const assert = require('node:assert/strict');
const createDeltaHandler = require('../src/delta-handler');
const DeviceRegistry = require('../src/device-registry');
const HADiscovery = require('../src/ha-discovery');
const MQTTClient = require('../src/mqtt-client');
const SensorConverter = require('../src/sensor-converter');
const { homeassistant, sensors } = require('../app-config.json');

const position = 'navigation.position';
const next = 'navigation.courseGreatCircle.nextPoint.position';
const dilution = 'navigation.gnss.positionDilution';
const satellites = 'navigation.gnss.satellitesInView';
const provider = 'YD-NMEA2000-udp';

function fixture(t, rawMode = false) {
  const config = { homeassistant, sensors, rawMode };
  const registry = new DeviceRegistry(config);
  const converter = new SensorConverter(config);
  converter.fetchMeta = async () => ({});
  const mqtt = new MQTTClient(config);
  const subscriptions = [];
  const messages = [];
  // Exercise the real wrapper's serialization without opening a socket.
  mqtt.client = {
    connected: false,
    subscribe: topic => subscriptions.push(topic),
    publish: (topic, payload, options) => messages.push({ topic, payload, options }),
  };
  const discovery = new HADiscovery(config, mqtt, registry);
  const handle = createDeltaHandler(mqtt, discovery, converter);
  let now = 1000;
  t.mock.method(Date, 'now', () => now);

  function connect() {
    mqtt.client.connected = true;
    mqtt.emit('connected');
  }
  async function send(values, source = { $source: provider + '.3' }, elapsed = 1000) {
    now += elapsed;
    await handle({ updates: [{ ...source, values }] });
  }

  // Check every captured message, including replays, even if a test only
  // asserts the last reading or a specific ID.
  t.after(() => {
    const configs = new Map();
    for (const { topic, payload, options } of messages) {
      assert.match(topic, /^homeassistant\/sensor\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/(config|state)$/);
      assert.equal(typeof payload, 'string');
      if (topic.endsWith('/config')) {
        const config = JSON.parse(payload);
        assert.equal(config.state_topic, topic.replace(/config$/, 'state'));
        assert.deepEqual(options, { qos: 1, retain: true });
        configs.set(config.state_topic, config);
        continue;
      }
      const config = configs.get(topic);
      assert.ok(config, 'state before discovery on ' + topic);
      assert.deepEqual(options, { qos: 0, retain: false });
      assert.ok(payload.length <= 255, topic);
      if (config.value_template) {
        assert.equal(config.value_template, '{{ value_json.value }}');
        assert.equal(config.json_attributes_topic, topic);
        assert.equal(config.state_class, undefined);
        assert.equal(config.unit_of_measurement, undefined);
        const obj = JSON.parse(payload);
        assert.deepEqual(Object.keys(obj).sort(), ['latitude', 'longitude', 'value']);
        if (obj.value === null) {
          assert.deepEqual(obj, { value: null, latitude: null, longitude: null });
        } else {
          assert.ok(Number.isFinite(obj.latitude) && Number.isFinite(obj.longitude));
          assert.equal(obj.value, obj.latitude.toFixed(6) + ', ' + obj.longitude.toFixed(6));
        }
      } else {
        assert.equal(config.json_attributes_topic, undefined);
        assert.doesNotMatch(payload, /^\s*[\[{]/);
        assert.notEqual(payload, 'unknown');
      }
    }
  });

  function readings() {
    return messages.filter(m => m.topic.endsWith('/state')).map(m => m.payload);
  }
  function discoveries() {
    return messages.filter(m => m.topic.endsWith('/config')).map(m => JSON.parse(m.payload));
  }
  return { registry, mqtt, connect, send, messages, subscriptions, readings, discoveries };
}

test('position stays JSON across missing, zero, valid and malformed fixes', async t => {
  const { connect, send, readings, discoveries } = fixture(t);
  connect();
  const values = [null, { latitude: 0, longitude: 0 }, { latitude: 47.1234567, longitude: 0 },
    { latitude: 0, longitude: -122 }, 2, { latitude: null, longitude: 12 },
    { latitude: Infinity, longitude: 1 }, { latitude: '1', longitude: 0 }];
  for (const value of values) await send([{ path: position, value }]);
  assert.equal(discoveries().length, 1);
  assert.equal(discoveries()[0].unique_id, 'n2k_src_3_navigation_position');
  assert.deepEqual(readings().map(s => JSON.parse(s).value), [
    null, '0.000000, 0.000000', '47.123457, 0.000000', '0.000000, -122.000000',
    null, null, null, null,
  ]);
});

test('dilution and waypoint coordinate fields are scalar, waypoint fixes are JSON', async t => {
  const { connect, send, readings, discoveries } = fixture(t);
  connect();
  const source = { source: { label: provider, src: '25' } };
  for (const value of [null, 0, 1.25, NaN]) await send([{ path: dilution, value }]);
  for (const value of [null, 0, 12.1234567]) {
    await send([{ path: next + '.latitude', value }, { path: next + '.longitude', value }], source);
  }
  await send([{ path: next, value: { latitude: 0, longitude: 7 } }], source);
  const configs = discoveries();
  assert.deepEqual(configs.map(c => !!c.value_template), [false, false, false, true]);
  assert.equal(configs[1].unique_id, 'n2k_src_25_navigation_courseGreatCircle_nextPoint_position_latitude');
  assert.deepEqual(readings().slice(0, 10), [
    'None', '0', '1.25', 'None', 'None', 'None', '0', '0', '12.1234567', '12.1234567',
  ]);
  assert.equal(JSON.parse(readings()[10]).value, '0.000000, 7.000000');
  assert.deepEqual(readings().slice(11), ['0', '7']);
  await send([{ path: next, value: { latitude: null, longitude: null } }], source);
  assert.equal(JSON.parse(readings()[13]).value, null);
  assert.deepEqual(readings().slice(14), ['None', 'None']);
  assert.equal(discoveries().length, 4);
});

test('satellites in view is a count for arrays, Signal K objects and direct counts', async t => {
  const { connect, send, readings, discoveries } = fixture(t);
  connect();
  const list = Array.from({ length: 35 }, (_, id) => ({ id, elevation: 1, azimuth: 3, SNR: 12 }));
  assert.ok(JSON.stringify(list).length > 948);
  for (const value of [list, { count: 35, satellites: list }, { satellites: [] }, [], 8, 0, null]) {
    await send([{ path: satellites, value }]);
  }
  assert.deepEqual(readings(), ['35', '35', '0', '0', '8', '0', 'None']);
  assert.equal(discoveries().length, 1);
  assert.equal(discoveries()[0].value_template, undefined);
});

test('simple objects expand, oversized strings and unsupported collections stay off scalar topics', async t => {
  const { connect, send, readings, discoveries } = fixture(t);
  connect();
  await send([
    { path: 'navigation.attitude', value: { yaw: 0, pitch: 1 }, meta: { units: 'rad' } },
    { path: 'navigation.datetime', value: null },
    { path: 'navigation.log', value: 0 },
  ]);
  for (const value of ['x'.repeat(255), 'x'.repeat(256), { nested: { a: 1 } }, [1], '{"a":2}', false]) {
    await send([{ path: 'test.status', value }]);
  }
  assert.deepEqual(readings(), ['0', '57.3', 'None', '0', 'x'.repeat(255), 'None', 'None', 'None', 'None', 'false']);
  assert.equal(discoveries()[0].unit_of_measurement, '°');
  assert.ok(discoveries().every(c => !c.value_template));
});

test('provider-qualified metadata preserves legacy numeric and named sensor IDs', async t => {
  const { connect, registry, send, discoveries, readings } = fixture(t);
  registry.parseDevices({
    'n2k-output': { 35: { n2k: { manufacturerCode: 'Other', modelId: 'Old' } } },
    [provider]: { 35: { n2k: { 'Manufacturer Code': 'Acme', 'Model ID': 'Sounder' } } },
    'another.provider': { 18: { n2k: { manufacturerCode: 'Other', modelId: 'GPS' } } },
    misc: { foo: null },
  });
  assert.equal(registry.getDevice('35'), null);
  assert.equal(registry.getDevice('n2k-output.35').model, 'Old');
  assert.equal(registry.getDevice(18).model, 'GPS');
  connect();
  const depth = [{ path: 'environment.depth.belowTransducer', value: 0 }];
  await send(depth, { $source: provider + '.35' });
  await send(depth, { source: { label: provider, src: '35', type: 'NMEA2000' } });
  await send(depth, { source: 'another.provider.18' });
  await send(depth, { source: 'derived-data' });
  await send(depth, { source: { src: 'signalk_mqtt_import', label: 'Other' } });
  await send(depth, { source: { src: 0, label: 'n2k-output' } });
  const configs = discoveries();
  assert.deepEqual(configs.map(c => c.unique_id), [
    'n2k_src_35_environment_depth_belowTransducer',
    'n2k_src_18_environment_depth_belowTransducer',
    'n2k_src_derived-data_environment_depth_belowTransducer',
    'n2k_src_signalk_mqtt_import_environment_depth_belowTransducer',
    'n2k_src_n2k-output_environment_depth_belowTransducer',
  ]);
  assert.deepEqual(configs[0].device.identifiers, ['n2k_src_35']);
  assert.equal(configs[0].device.name, 'Acme Sounder');
  assert.equal(configs[0].state_topic, 'homeassistant/sensor/n2k_src_35/environment_depth_belowTransducer/state');
  assert.equal(configs[1].device.model, 'GPS');
  assert.equal(readings().length, 6);
});

test('unqualified and structured source addresses resolve device metadata', async t => {
  const { connect, registry, send, discoveries } = fixture(t);
  registry.parseDevices({
    [provider]: { 35: { n2k: { modelId: 'Depth' } }, 18: { n2k: { modelId: 'GPS' } } },
    'n2k-output': { 35: { n2k: { modelId: 'Other' } } },
  });
  connect();
  const values = [{ path: 'navigation.log', value: 0 }];
  await send(values, { source: '18' });
  await send(values, { source: { src: '35', label: 'Sensor' }, $source: provider + '.35' });
  assert.deepEqual(discoveries().map(c => c.device.model), ['GPS', 'Depth']);
});

test('invalid paths and nodes are skipped, dotted N2K addresses use their numeric node', async t => {
  const { connect, send, messages, discoveries } = fixture(t);
  connect();
  await send(['', null, undefined, 'bad/part', 'bad name', 'bad#', '+'].map(path => ({ path, value: 1 })));
  await send([{ path: 'navigation.log', value: 2 }], { source: 'bad.node' });
  assert.deepEqual(messages, []);
  await send([{ path: position, value: null }], { $source: 'n2k-output.18' });
  // An aliased path cannot switch a JSON topic back to a scalar.
  await send([{ path: 'navigation_position', value: 2 }], { source: 'n2k-output.18' });
  assert.equal(messages.length, 2);
  assert.equal(discoveries()[0].unique_id, 'n2k_src_18_navigation_position');
});

test('offline discovery, reconnect and HA birth replay configs only, even without a fresh delta', async t => {
  const { connect, send, mqtt, messages, subscriptions, readings } = fixture(t);
  await send([{ path: position, value: null }]);
  assert.deepEqual(messages, []);
  connect();
  assert.equal(messages.length, 1);
  const first = messages[0];
  await send([{ path: position, value: { latitude: 0, longitude: 10 } }], undefined, 1);
  await send([{ path: position, value: null }], undefined, 1);
  assert.equal(readings().length, 1, 'online throttle still applies');
  mqtt.client.connected = false;
  mqtt.emit('disconnected');
  await send([{ path: dilution, value: 0 }, { path: position, value: null }]);
  assert.equal(messages.length, 2);
  connect();
  assert.deepEqual(subscriptions, ['homeassistant/status', 'homeassistant/status']);
  assert.equal(messages.length, 4);
  assert.deepEqual(messages[2], first);
  assert.equal(JSON.parse(messages[3].payload).unique_id, 'n2k_src_3_navigation_gnss_positionDilution');
  mqtt.emit('message', 'elsewhere/status', Buffer.from('online'));
  mqtt.emit('message', 'homeassistant/status', Buffer.from('offline'));
  assert.equal(messages.length, 4);
  mqtt.emit('message', 'homeassistant/status', Buffer.from('online'));
  assert.deepEqual(messages.slice(4), messages.slice(2, 4));
  assert.equal(readings().length, 1);
});

test('raw mode keeps its ID suffix, precision and payload shapes', async t => {
  const { connect, send, readings, discoveries } = fixture(t, true);
  connect();
  await send([
    { path: position, value: { latitude: 0, longitude: 0 }, meta: { units: 'rad' } },
    { path: dilution, value: 0.123456 },
    { path: satellites, value: [] },
  ]);
  assert.equal(discoveries()[0].unique_id, 'n2k_src_3_navigation_position_raw');
  assert.equal(JSON.parse(readings()[0]).latitude, 0);
  assert.deepEqual(readings().slice(1), ['0.123456', '0']);
});

const { isPosition } = require('./sensor-paths');

const VALID_ID = /^[a-zA-Z0-9_-]+$/;
const DISCOVERY_OPTIONS = { qos: 1, retain: true };
const REPLAY_DEBOUNCE_MS = 3000;

class HADiscovery {
  constructor(config, mqttClient, deviceRegistry = null) {
    this.config = config;
    this.mqttClient = mqttClient;
    this.deviceRegistry = deviceRegistry;
    // Remember desired configs, including sensors first seen while disconnected.
    this.configs = new Map();
    this.lastReplayRequest = -Infinity;
    deviceRegistry?.on('updated', () => {
      for (const entry of this.configs.values()) {
        if (this.resolveDevice(entry)) this.sendConfig(entry);
      }
    });
    const statusTopic = `${config.homeassistant.discoveryPrefix}/status`;
    mqttClient.on('connected', () => {
      mqttClient.subscribe(statusTopic);
      this.replay();
    });
    mqttClient.on('message', (topic, payload) => {
      if (topic === statusTopic && payload.toString() === 'online') this.replay();
    });
  }

  replay() {
    if (!this.mqttClient.connected || !this.configs.size) return;
    // Replay immediately on the first event in a burst. Always flush configs
    // created or corrected offline, even on a rapid reconnect.
    const now = Date.now();
    const replayAll = now - this.lastReplayRequest >= REPLAY_DEBOUNCE_MS;
    this.lastReplayRequest = now;
    for (const entry of this.configs.values()) {
      if (replayAll || entry.pending) this.sendConfig(entry);
    }
  }

  sendConfig(entry) {
    entry.pending = !this.mqttClient.connected;
    if (!entry.pending) this.mqttClient.publish(entry.topic, entry.payload, DISCOVERY_OPTIONS);
  }

  // A failed sources fetch leaves the provider label in place. Resolve it
  // once, preserving the original IDs, topics and sensor metadata.
  resolveDevice(entry) {
    if (!entry.unresolved) return false;
    const { sourceId, provider } = entry.unresolved;
    const device = this.deviceRegistry?.getDevice(sourceId, provider);
    if (!device) return false;
    entry.payload.device = {
      ...entry.payload.device,
      name: `${device.manufacturer} ${device.model}`,
      manufacturer: device.manufacturer,
      model: device.model,
    };
    entry.unresolved = null;
    return true;
  }

  validIds(path, sourceId) {
    return typeof path === 'string' && VALID_ID.test(this.getSensorId(path)) &&
      VALID_ID.test(this.getDeviceId(sourceId));
  }

  /**
   * Register discovery once per topic and return the matching state topic.
   * @param {string} signalkPath - SignalK path (e.g., "navigation.speedOverGround")
   * @param {Object} sensorConfig - Sensor configuration from config.json
   * @param {string} sourceId - N2K source ID (e.g., "3", "35", "43")
   * @param {string} sourceLabel - Human-readable source label
   * @param {Object} source - Full source object from SignalK message
   * @param {Object} meta - SignalK meta object (optional, for raw mode unit labeling)
   */
  publishDiscovery(signalkPath, sensorConfig, sourceId, sourceLabel, source, meta = null) {
    if (!this.validIds(signalkPath, sourceId)) return null;
    const stateTopic = this.getStateTopic(signalkPath, sourceId);
    const existing = this.configs.get(stateTopic);
    // Dots and underscores can map different paths to the same topic.
    if (existing) return existing.path === signalkPath ? stateTopic : null;

    const sensorId = this.getSensorId(signalkPath);
    const discoveryTopic = this.getDiscoveryTopic(signalkPath, sourceId);
    const deviceId = this.getDeviceId(sourceId);

    // Build entity name (add " (raw)" suffix if raw_mode is enabled)
    const entityName = this.config.rawMode
      ? `${sensorConfig.name} (raw)`
      : sensorConfig.name;

    // Build unique_id (add "_raw" suffix if raw_mode is enabled)
    const uniqueId = this.config.rawMode
      ? `${deviceId}_${sensorId}_raw`
      : `${deviceId}_${sensorId}`;

    const discoveryPayload = {
      name: entityName,
      unique_id: uniqueId,
      state_topic: stateTopic,
      device: {
        identifiers: [deviceId],
        name: sourceLabel,
        manufacturer: 'NMEA 2000',
        model: source.type || 'NMEA 2000 Device',
        via_device: this.config.homeassistant.deviceId,
      },
    };

    // A position is a formatted coordinate pair, even if metadata includes units.
    if (isPosition(signalkPath)) {
      discoveryPayload.value_template = '{{ value_json.value }}';
      discoveryPayload.json_attributes_topic = stateTopic;
    } else {
      this.addScalarMetadata(discoveryPayload, sensorConfig, meta);
    }

    if (sensorConfig.icon) {
      discoveryPayload.icon = sensorConfig.icon;
    }

    const entry = {
      path: signalkPath, topic: discoveryTopic, payload: discoveryPayload,
      unresolved: { sourceId, provider: source.provider },
    };
    this.resolveDevice(entry);
    this.configs.set(stateTopic, entry);
    this.sendConfig(entry);
    console.log(`Discovered: ${entityName} (${signalkPath}) on ${discoveryPayload.device.name}`);
    return stateTopic;
  }

  addScalarMetadata(discoveryPayload, sensorConfig, meta) {
    // Add device_class (only in normal mode for speed/wind/temp)
    // In raw mode, omit device_class so HA doesn't try to convert
    if (!this.config.rawMode && sensorConfig.deviceClass) {
      discoveryPayload.device_class = sensorConfig.deviceClass;
    }

    // Handle unit of measurement
    if (this.config.rawMode) {
      // RAW MODE: Use meta.units if available, otherwise omit unit entirely
      if (meta && meta.units) {
        discoveryPayload.unit_of_measurement = meta.units;
      }
    } else if (sensorConfig.unit) {
      // NORMAL MODE: Use target units (conversions already applied in sensor-converter)
      discoveryPayload.unit_of_measurement = sensorConfig.unit;

      // For angles: sensor-converter already converted rad→degrees, just set precision
      if (sensorConfig.unit === '°') {
        discoveryPayload.suggested_display_precision = 1;
      }
    }

    if (sensorConfig.unit && typeof sensorConfig.unit === 'string') {
      discoveryPayload.state_class = 'measurement';
    }
  }

  /**
   * Get device ID for a specific N2K source
   * @param {string} sourceId - N2K source ID
   * @returns {string} - Device ID
   */
  getDeviceId(sourceId) {
    return `n2k_src_${sourceId}`;
  }

  /**
   * Get Home Assistant discovery topic
   * @param {string} signalkPath - SignalK path
   * @param {string} sourceId - N2K source ID
   * @returns {string} - Discovery topic
   */
  getDiscoveryTopic(signalkPath, sourceId) {
    const component = this.getComponentType(signalkPath);
    const sensorId = this.getSensorId(signalkPath);
    const deviceId = this.getDeviceId(sourceId);
    return `${this.config.homeassistant.discoveryPrefix}/${component}/${deviceId}/${sensorId}/config`;
  }

  /**
   * Get state topic for sensor
   * @param {string} signalkPath - SignalK path
   * @param {string} sourceId - N2K source ID
   * @returns {string} - State topic
   */
  getStateTopic(signalkPath, sourceId) {
    const sensorId = this.getSensorId(signalkPath);
    const deviceId = this.getDeviceId(sourceId);
    return `${this.config.homeassistant.discoveryPrefix}/sensor/${deviceId}/${sensorId}/state`;
  }

  /**
   * Get Home Assistant component type based on SignalK path
   * @param {string} signalkPath - SignalK path
   * @returns {string} - Component type (sensor, binary_sensor, etc.)
   */
  getComponentType(signalkPath) {
    // Most marine data are sensors
    // Could be extended for binary_sensors, switches, etc.
    return 'sensor';
  }

  /**
   * Generate sensor ID from SignalK path
   * @param {string} signalkPath - SignalK path
   * @returns {string} - Sensor ID
   */
  getSensorId(signalkPath) {
    return signalkPath.replace(/\./g, '_').replace(/\*/g, 'wildcard');
  }
}

module.exports = HADiscovery;

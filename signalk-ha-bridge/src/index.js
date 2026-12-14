require('dotenv').config();
const fs = require('fs');
const path = require('path');
const MQTTClient = require('./mqtt-client');
const SignalKClient = require('./signalk-client');
const HADiscovery = require('./ha-discovery');
const SensorConverter = require('./sensor-converter');
const DeviceRegistry = require('./device-registry');
const createDeltaHandler = require('./delta-handler');

// Catch unhandled promise rejections so they don't silently kill the process
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
});

// Load configuration
const configPath = path.join(__dirname, '..', 'app-config.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

// Override config with environment variables if provided
if (process.env.MQTT_BROKER) config.mqtt.broker = process.env.MQTT_BROKER;
if (process.env.MQTT_PORT) config.mqtt.port = parseInt(process.env.MQTT_PORT);
if (process.env.MQTT_USERNAME) config.mqtt.username = process.env.MQTT_USERNAME;
if (process.env.MQTT_PASSWORD) config.mqtt.password = process.env.MQTT_PASSWORD;
if (process.env.SIGNALK_HOST) config.signalk.host = process.env.SIGNALK_HOST;
if (process.env.SIGNALK_PORT) config.signalk.port = parseInt(process.env.SIGNALK_PORT);
if (process.env.RAW_MODE !== undefined) config.rawMode = process.env.RAW_MODE === 'true';

// Default raw_mode to false if not set
if (config.rawMode === undefined) {
  config.rawMode = false;
}

console.log('🚢 N2K HA Bridge starting...');
console.log(`📡 SignalK Server: ${config.signalk.host}:${config.signalk.port}`);
console.log(`📡 MQTT Broker: ${config.mqtt.broker}:${config.mqtt.port}`);
console.log(`🔑 MQTT Auth: ${config.mqtt.username ? 'Enabled (user: ' + config.mqtt.username + ')' : 'Disabled'}`);
console.log(`🏠 Home Assistant Discovery: ${config.homeassistant.discoveryPrefix}`);
console.log(`📏 Unit Mode: ${config.rawMode ? 'Raw (debug)' : 'Auto (HA unit system)'}`);

// Initialize components
const mqttClient = new MQTTClient(config);
const signalKClient = new SignalKClient(config);
const deviceRegistry = new DeviceRegistry(config);
const haDiscovery = new HADiscovery(config, mqttClient, deviceRegistry);
const sensorConverter = new SensorConverter(config);

// Track if device registry is ready
let deviceRegistryReady = false;

// Initialize device registry
async function initializeDeviceRegistry() {
  try {
    console.log('📋 Fetching device information from SignalK...');
    await deviceRegistry.fetchDevices();
  } catch (error) {
    console.warn('⚠️  Could not fetch device registry from SignalK:', error.message);
    console.warn('⚠️  Continuing without device metadata...');
  } finally {
    deviceRegistryReady = true;
  }
}

// Handle MQTT connection (for Home Assistant integration)
mqttClient.on('connected', () => {
  console.log('✅ Connected to MQTT broker (Home Assistant)');
});

mqttClient.on('error', (error) => {
  console.error('❌ MQTT Error:', error.message);
});

mqttClient.on('reconnecting', () => {
  console.log('🔄 Reconnecting to MQTT broker...');
});

// Handle SignalK connection
signalKClient.on('connected', async () => {
  console.log('✅ Connected to SignalK WebSocket');

  // Fetch device metadata after connection
  await initializeDeviceRegistry();
});

signalKClient.on('hello', (message) => {
  console.log(`👋 SignalK Server: ${message.name || 'Unknown'} v${message.version || 'Unknown'}`);
  if (message.self) {
    console.log(`🚢 Vessel: ${message.self}`);
  }
});

const handleDelta = createDeltaHandler(mqttClient, haDiscovery, sensorConverter);
signalKClient.on('delta', async (data) => {
  if (!deviceRegistryReady) return;
  try {
    await handleDelta(data);
  } catch (error) {
    console.error('Error processing SignalK delta:', error.message);
  }
});

signalKClient.on('error', (error) => {
  console.error('SignalK error:', error.message);
});

signalKClient.on('disconnected', () => {
  console.log('🔌 Disconnected from SignalK');
});

// Graceful shutdown
function shutdown() {
  console.log('Shutting down...');
  signalKClient.disconnect();
  mqttClient.disconnect();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// Connect to MQTT broker and SignalK
mqttClient.connect();
signalKClient.connect();

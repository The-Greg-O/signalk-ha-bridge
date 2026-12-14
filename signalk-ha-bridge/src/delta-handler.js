const { isPosition, isSatellitesInView } = require('./sensor-paths');

const PUBLISH_THROTTLE_MS = 1000;
const QUALIFIED_SOURCE = /^(.+)\.(\d+)$/;

// Preserve 1.4.0's src/label precedence for valid IDs, including its fallback
// to the label for numeric src 0. Split only previously invalid dotted IDs.
function resolveSource(update) {
  const raw = update.source || update.$source || {};
  const source = typeof raw === 'string' ? { label: raw } : raw;
  const id = String(source.src || source.label || 'unknown');
  const qualified = QUALIFIED_SOURCE.exec(id);
  const sourceId = qualified?.[2] ?? id;
  // Signal K can include the full provider.address alongside source.src.
  const fullSource = qualified || QUALIFIED_SOURCE.exec(update.$source || source.label);
  let provider = source.src ? source.label : undefined;
  if (fullSource?.[2] === sourceId) provider = fullSource[1];
  const sourceLabel = provider || source.label || `N2K Source ${sourceId}`;
  return { sourceId, sourceLabel, source: { ...source, provider } };
}

function createDeltaHandler(mqttClient, haDiscovery, sensorConverter) {
  const lastPublishTime = new Map();

  return async function handleDelta(data) {
    for (const update of data?.updates || []) {
      const { sourceId, sourceLabel, source } = resolveSource(update);

      for (const { path, value, meta } of update.values || []) {
        if (!path || typeof path !== 'string') continue;
        const pathsToProcess = expandObjectPaths(path, value);

        for (const { path: expandedPath, value: expandedValue } of pathsToProcess) {
          if (!haDiscovery.validIds(expandedPath, sourceId)) continue;

          // Fetch meta from SignalK REST API if not in delta
          let metaForPath = meta;
          if (!metaForPath || Object.keys(metaForPath).length === 0) {
            metaForPath = await sensorConverter.fetchMeta(expandedPath);
          }

          // Get or auto-generate sensor configuration (pass meta for proper inference)
          const sensorConfig = sensorConverter.getSensorConfig(expandedPath, expandedValue, metaForPath);

          // Skip if explicitly disabled in config
          if (sensorConfig.enabled === false) {
            continue;
          }

          const stateTopic = haDiscovery.publishDiscovery(
            expandedPath, sensorConfig, sourceId, sourceLabel, source, metaForPath
          );
          if (!stateTopic || !mqttClient.connected) continue;

          const now = Date.now();
          const lastPublish = lastPublishTime.get(stateTopic);
          if (lastPublish !== undefined && now - lastPublish < PUBLISH_THROTTLE_MS) continue;

          const haValue = sensorConverter.convertValue(expandedPath, expandedValue, sensorConfig, metaForPath);
          mqttClient.publish(stateTopic, haValue);
          lastPublishTime.set(stateTopic, now);
        }
      }
    }
  };
}

/**
 * Expand object values into separate path/value pairs
 * E.g., attitude: {yaw, pitch, roll} → attitude.yaw, attitude.pitch, attitude.roll
 * @param {string} path - SignalK path
 * @param {*} value - SignalK value
 * @returns {Array} - Array of {path, value} objects
 */
function expandObjectPaths(path, value) {
  // 1.4.0 expanded incomplete next-point fixes into separate coordinate
  // sensors. Refresh those IDs on good fixes too so they don't stay stale.
  if (isPosition(path) && path.endsWith('.nextPoint.position')) {
    return [
      { path, value },
      { path: path + '.latitude', value: value?.latitude },
      { path: path + '.longitude', value: value?.longitude },
    ];
  }

  // Keep structured sensors together, including incomplete fixes and zeroes.
  if (isPosition(path) || isSatellitesInView(path)) {
    return [{ path, value }];
  }

  // If value is a simple object with numeric/string/boolean properties, expand it
  if (typeof value === 'object' && !Array.isArray(value) && value !== null) {
    const isSimpleObject = Object.values(value).every(v =>
      typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean' || v === null
    );

    if (isSimpleObject) {
      const expanded = [];
      for (const [key, val] of Object.entries(value)) {
        expanded.push({
          path: `${path}.${key}`,
          value: val
        });
      }
      return expanded.length > 0 ? expanded : [{ path, value }];
    }
  }

  // Default: return as-is
  return [{ path, value }];
}

module.exports = createDeltaHandler;

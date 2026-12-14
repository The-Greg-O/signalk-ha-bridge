// Discovery, object expansion and conversion must agree even on a null first delta.
function isPosition(path) {
  return path.startsWith('navigation.') && path.endsWith('.position');
}

function isSatellitesInView(path) {
  return path === 'satellitesInView' || path.endsWith('.satellitesInView');
}

module.exports = { isPosition, isSatellitesInView };

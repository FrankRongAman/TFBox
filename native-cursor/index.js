// native-cursor entry point
// Loads the compiled .node file - handles both node-gyp and electron-rebuild paths
'use strict';

const path = require('path');

// electron-rebuild puts binaries in bin/{platform}-{arch}-{abi}/
// node-gyp puts binaries in build/Release/
const possiblePaths = [
  path.join(__dirname, 'build', 'Release', 'cursor_native.node'),
  path.join(__dirname, 'bin', process.platform + '-' + process.arch + '-' + process.versions.modules, 'native-cursor.node'),
];

for (const p of possiblePaths) {
  try {
    module.exports = require(p);
    return;
  } catch (e) {
    // try next path
  }
}

throw new Error(
  'native-cursor: Could not find compiled .node binary. Tried:\n  ' +
  possiblePaths.join('\n  ')
);

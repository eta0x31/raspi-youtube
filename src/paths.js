// Where RaspiCast keeps its code and its machine data.
//
// The code (APP_DIR) is replaced on every update, so everything the device
// writes — settings, access code, pairing data, watch history, logs, the TLS cert
// and the background media — lives in DATA_DIR instead:
//
//   Pi (install.sh):   APP_DIR  = /opt/raspicast/current  (→ releases/<version>)
//                      DATA_DIR = /opt/raspicast/data      (RASPICAST_DATA_DIR)
//   Dev checkout:      APP_DIR  = DATA_DIR = the repository root
//
// The installed version is the RELEASE file install.sh writes into APP_DIR
// ("dev" when running from a source checkout).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DATA_DIR = path.resolve(process.env.RASPICAST_DATA_DIR || APP_DIR);

/** A file or directory inside DATA_DIR. */
export const dataPath = (...parts) => path.join(DATA_DIR, ...parts);

/**
 * Background media: $BG_DIR, else DATA_DIR/backgrounds when it exists (installed
 * devices), else the folder bundled with the code (empty in the repository).
 */
export const BG_DIR = (() => {
  if (process.env.BG_DIR) return path.resolve(process.env.BG_DIR);
  const inData = dataPath('backgrounds');
  try {
    if (fs.statSync(inData).isDirectory()) return inData;
  } catch {
    /* not there */
  }
  return path.join(APP_DIR, 'public', 'backgrounds');
})();

let version = null;
/** The installed release tag (e.g. "v1.2.0"), or "dev" for a source checkout. */
export function currentVersion() {
  if (version == null) {
    try {
      version = fs.readFileSync(path.join(APP_DIR, 'RELEASE'), 'utf8').trim() || 'dev';
    } catch {
      version = 'dev';
    }
  }
  return version;
}

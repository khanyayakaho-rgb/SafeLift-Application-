/* ============================================================================
 * SafeLift Voice — local storage (IndexedDB)
 *
 * Recordings, transcripts and enrolled voice profiles all stay on the device.
 * Nothing here talks to a network.
 * ========================================================================== */
(function (root) {
  'use strict';

  const DB_NAME = 'SafeLiftVoiceDB';
  const DB_VERSION = 1;

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('sessions')) {
          const s = db.createObjectStore('sessions', { keyPath: 'id', autoIncrement: true });
          s.createIndex('createdAt', 'createdAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('profiles')) {
          db.createObjectStore('profiles', { keyPath: 'name' });
        }
        if (!db.objectStoreNames.contains('settings')) {
          db.createObjectStore('settings', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function run(store, mode, fn) {
    return openDB().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    }));
  }

  const Store = {
    /* ----------------------------------------------------------- sessions */

    saveSession(session) {
      const record = Object.assign({}, session);
      if (!record.createdAt) record.createdAt = new Date().toISOString();
      return run('sessions', 'readwrite', (s) => (record.id ? s.put(record) : s.add(record)));
    },

    getSession(id) { return run('sessions', 'readonly', (s) => s.get(id)); },

    async listSessions() {
      const all = await run('sessions', 'readonly', (s) => s.getAll());
      return all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    },

    deleteSession(id) { return run('sessions', 'readwrite', (s) => s.delete(id)); },

    /* ----------------------------------------------------------- profiles */

    saveProfile(profile) {
      return run('profiles', 'readwrite', (s) => s.put(
        Object.assign({ createdAt: new Date().toISOString() }, profile)
      ));
    },

    listProfiles() { return run('profiles', 'readonly', (s) => s.getAll()); },

    deleteProfile(name) { return run('profiles', 'readwrite', (s) => s.delete(name)); },

    /* ----------------------------------------------------------- settings */

    async getSettings(defaults) {
      const rows = await run('settings', 'readonly', (s) => s.getAll());
      const out = Object.assign({}, defaults);
      for (const row of rows) out[row.key] = row.value;
      return out;
    },

    setSetting(key, value) {
      return run('settings', 'readwrite', (s) => s.put({ key, value }));
    },

    /** Rough on-device footprint, for the storage line in the library. */
    async usage() {
      if (navigator.storage && navigator.storage.estimate) {
        try {
          const { usage, quota } = await navigator.storage.estimate();
          return { usage, quota };
        } catch (err) { /* fall through */ }
      }
      return null;
    },
  };

  root.VoiceStore = Store;
})(typeof self !== 'undefined' ? self : globalThis);

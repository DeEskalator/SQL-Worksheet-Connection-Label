// @ts-check
'use strict';

/**
 * Tails the output log "SQL Developer - Log" and reports worksheet attach/detach
 * events. SQL Developer writes an entry like this for every assignment:
 *
 *   [12/03/26, 10:49:03.725] [Worksheet       ] [INFO ] Action details
 *   {
 *     "action": "Attach",
 *     "connection": { "name": "dwh" },
 *     "worksheet": { "uri": "Untitled-2" },
 *     ...
 *   }
 *
 * "worksheet.uri" is the document's uri.path.
 * The log lives at <logs>/<window>/exthost/output_logging_<ts>/<n>-SQL Developer - Log.log.
 */

const fs = require('fs');
const path = require('path');

const LOG_FILE_RE = /^\d+-SQL Developer - Log\.log$/;
const HEADER_RE = /^\[[^\]]+\] \[Worksheet\s*\] \[\w+\s*\] Action details\s*$/;

/**
 * @typedef {{ action: 'Attach' | 'Detach', connection: string, worksheetPath: string }} SessionEvent
 * @typedef {{ connection: string, attached: boolean }} SessionState
 */

class SqlDevLogWatcher {
  /**
   * @param {string} exthostDir ".../exthost" directory of the running extension host
   * @param {(e: SessionEvent) => void} onEvent
   * @param {{ info: Function, warn: Function, debug: Function }} log
   */
  constructor(exthostDir, onEvent, log) {
    this.exthostDir = exthostDir;
    this.onEvent = onEvent;
    this.log = log;
    /** @type {Map<string, SessionState>} worksheetPath -> state */
    this.state = new Map();
    /** @type {string | undefined} */
    this.file = undefined;
    this.offset = 0;
    this.partial = '';
    /** @type {string[] | undefined} collected JSON lines of the current entry */
    this.block = undefined;
    this.expectBlock = false;
    this.reading = false;
    this.readAgain = false;
    /** @type {fs.FSWatcher | undefined} */
    this.watcher = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.timer = undefined;
    this.disposed = false;
  }

  /** true once the log file has been found */
  get active() {
    return !!this.file;
  }

  /** @param {string} worksheetPath */
  get(worksheetPath) {
    return this.state.get(worksheetPath);
  }

  async start() {
    await this.locate();
    // Safety net in case fs.watch misses events, and to find the file
    // if it does not exist yet at startup.
    this.timer = setInterval(() => {
      if (!this.file) this.locate();
      else this.read();
    }, 1000);
  }

  async locate() {
    const file = findLogFile(this.exthostDir);
    if (!file || file === this.file) return;
    this.log.info(`Reading SQL Developer log: ${file}`);
    this.file = file;
    this.offset = 0;
    this.partial = '';
    this.state.clear();
    this.watcher?.close();
    try {
      this.watcher = fs.watch(file, () => this.read());
    } catch (e) {
      this.log.warn('fs.watch not available, falling back to polling only', e);
    }
    await this.read(true);
  }

  /** @param {boolean} [replay] Initial read: only build up state, emit no events */
  async read(replay = false) {
    if (!this.file || this.disposed) return;
    if (this.reading) {
      this.readAgain = true;
      return;
    }
    this.reading = true;
    try {
      do {
        this.readAgain = false;
        const { size } = await fs.promises.stat(this.file);
        if (size < this.offset) {
          // File was recreated or truncated
          this.offset = 0;
          this.partial = '';
          this.state.clear();
        }
        if (size === this.offset) continue;
        const fh = await fs.promises.open(this.file, 'r');
        try {
          const buf = Buffer.alloc(size - this.offset);
          const { bytesRead } = await fh.read(buf, 0, buf.length, this.offset);
          this.offset += bytesRead;
          this.consume(buf.subarray(0, bytesRead).toString('utf8'), replay);
        } finally {
          await fh.close();
        }
      } while (this.readAgain);
    } catch (e) {
      this.log.warn('Error while reading the SQL Developer log', e);
    } finally {
      this.reading = false;
    }
  }

  /**
   * @param {string} chunk
   * @param {boolean} replay
   */
  consume(chunk, replay) {
    const text = this.partial + chunk;
    const lines = text.split('\n');
    this.partial = lines.pop() ?? ''; // keep the incomplete last line for later
    for (const raw of lines) {
      const line = raw.replace(/\r$/, '');
      if (this.block) {
        this.block.push(line);
        if (line === '}') {
          const json = this.block.join('\n');
          this.block = undefined;
          this.handleEntry(json, replay);
        }
      } else if (this.expectBlock) {
        this.expectBlock = false;
        if (line === '{') this.block = [line];
      } else if (HEADER_RE.test(line)) {
        this.expectBlock = true;
      }
    }
  }

  /**
   * @param {string} json
   * @param {boolean} replay
   */
  handleEntry(json, replay) {
    let entry;
    try {
      entry = JSON.parse(json);
    } catch {
      return;
    }
    const action = entry?.action;
    const connection = entry?.connection?.name;
    const worksheetPath = entry?.worksheet?.uri;
    if ((action !== 'Attach' && action !== 'Detach') || typeof worksheetPath !== 'string') return;

    if (action === 'Attach' && typeof connection === 'string') {
      this.state.set(worksheetPath, { connection, attached: true });
    } else if (action === 'Detach') {
      const prev = this.state.get(worksheetPath);
      this.state.set(worksheetPath, { connection: prev?.connection ?? connection ?? '', attached: false });
    }
    this.log.debug(`${action} ${worksheetPath} -> ${connection}`);
    if (!replay) this.onEvent({ action, connection: connection ?? '', worksheetPath });
  }

  /**
   * Replace the old name when a connection is renamed.
   * @param {string} oldName
   * @param {string} newName
   */
  renameConnection(oldName, newName) {
    for (const st of this.state.values()) if (st.connection === oldName) st.connection = newName;
  }

  dispose() {
    this.disposed = true;
    this.watcher?.close();
    if (this.timer) clearInterval(this.timer);
  }
}

/**
 * Find the newest output_logging_* directory that contains the SQL Developer log file.
 * @param {string} exthostDir
 */
function findLogFile(exthostDir) {
  let dirs;
  try {
    dirs = fs.readdirSync(exthostDir).filter((d) => d.startsWith('output_logging_')).sort().reverse();
  } catch {
    return undefined;
  }
  for (const d of dirs) {
    let files;
    try {
      files = fs.readdirSync(path.join(exthostDir, d));
    } catch {
      continue;
    }
    const f = files.find((n) => LOG_FILE_RE.test(n));
    if (f) return path.join(exthostDir, d, f);
  }
  return undefined;
}

module.exports = { SqlDevLogWatcher, findLogFile };

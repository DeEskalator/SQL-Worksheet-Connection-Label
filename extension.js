// @ts-check
'use strict';

/**
 * Shows the connection of an Oracle SQL Developer worksheet in its tab title.
 *
 * SQL Developer creates worksheets as "untitled" documents. For such documents
 * VS Code uses the first line of text as the tab title
 * (workbench.editor.untitled.labelFormat = "content"). This extension therefore
 * inserts a comment line such as "-- ⛁ HR_DEV" at the top.
 *
 * Where the connection name comes from: SQL Developer logs every worksheet
 * attach/detach, including the connection name, to its output log
 * "SQL Developer - Log" (ConnectionManager.setSessionForDocument is the only way
 * a session gets assigned, and it always logs). The extension tails that log
 * (see sqldevLog.js).
 *
 * The public SQL Developer API is only used to learn about renamed connections.
 */

const path = require('path');
const vscode = require('vscode');
const { SqlDevLogWatcher } = require('./sqldevLog');

const SQLDEV_ID = 'Oracle.sql-developer';
const LANGUAGE_ID = 'oracle-sql';
const CFG = 'sqlWorksheetLabel';
const DEFAULT_HEADER = '-- ⛁ ${connection}';
// Header lines written by earlier versions, so they get replaced instead of duplicated
const LEGACY_HEADER_RE = /^-- 🔌 .+$/;

/** @type {vscode.LogOutputChannel} */
let log;
/** @type {any} SQL Developer API (optional) */
let api;
/** @type {SqlDevLogWatcher} */
let logWatcher;

/**
 * Connection for which we last wrote the header line in a document.
 * If the user deletes the line, it is not inserted again for the same connection.
 * @type {Map<string, string>} uri -> connection name
 */
const appliedHeaderFor = new Map();

/** @type {vscode.ExtensionContext} */
let ctx;

/** @param {vscode.ExtensionContext} context */
async function activate(context) {
  ctx = context;
  log = vscode.window.createOutputChannel('SQL Worksheet Label', { log: true });
  context.subscriptions.push(log);

  try {
    api = await vscode.extensions.getExtension(SQLDEV_ID)?.activate();
  } catch (e) {
    log.warn('SQL Developer API not available, renamed connections will not be detected', e);
  }

  logWatcher = new SqlDevLogWatcher(path.dirname(context.logUri.fsPath), onLogEvent, log);
  context.subscriptions.push(logWatcher);

  context.subscriptions.push(
    vscode.commands.registerCommand('sqlWorksheetLabel.showLog', () => log.show()),
    vscode.workspace.onDidOpenTextDocument((doc) => refresh(doc)),
    vscode.workspace.onDidCloseTextDocument((doc) => appliedHeaderFor.delete(doc.uri.toString())),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration(`${CFG}.headerFormat`)) checkHeaderFormat();
      if (e.affectsConfiguration(CFG)) {
        appliedHeaderFor.clear();
        refreshAll();
      }
    }),
  );

  if (api && typeof api.connections === 'function') {
    context.subscriptions.push(
      api.connections().onDidChangeConnectionStatus((/** @type {any} */ ev) => {
        if (ev?.oldName && ev?.newName && ev.oldName !== ev.newName) {
          logWatcher.renameConnection(ev.oldName, ev.newName);
          refreshAll();
        }
      }),
    );
  }

  await logWatcher.start();
  if (!logWatcher.active) log.warn('SQL Developer log not found yet, still looking.');
  refreshAll();
  checkHeaderFormat();
  log.info('Active.');
}

function deactivate() {}

/** @param {import('./sqldevLog').SessionEvent} ev */
function onLogEvent(ev) {
  log.info(`${ev.action}: ${ev.worksheetPath} -> ${ev.connection}`);
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.uri.path === ev.worksheetPath) refresh(doc);
  }
}

function refreshAll() {
  for (const doc of vscode.workspace.textDocuments) refresh(doc);
}

/** @param {vscode.TextDocument} doc */
function isWorksheet(doc) {
  return doc.languageId === LANGUAGE_ID && (doc.uri.scheme === 'untitled' || doc.uri.scheme === 'file');
}

/** @param {vscode.TextDocument} doc */
function refresh(doc) {
  if (doc.isClosed || !isWorksheet(doc)) return;
  const ls = logWatcher?.active ? logWatcher.get(doc.uri.path) : undefined;
  if (ls?.attached) {
    applyHeader(doc, ls.connection).catch((e) => log.warn('Failed to write header line', e));
  }
}

// ---------------------------------------------------------------- Tab title

function headerFormat() {
  const f = vscode.workspace.getConfiguration(CFG).get('headerFormat', DEFAULT_HEADER);
  return f.includes('${connection}') ? f : DEFAULT_HEADER;
}

/**
 * Checks the header format and returns a warning if it is problematic.
 * @param {string} f
 * @returns {string | undefined}
 */
function headerFormatProblem(f) {
  if (!f.trimStart().startsWith('--')) {
    return 'The header format does not start with "--". The line is then not an SQL comment and gets in the way when running statements.';
  }
  const [pre, post = ''] = f.split('${connection}');
  const marker = (pre.replace(/^\s*--/, '') + post).trim();
  if (!marker) {
    return 'The header format contains no distinctive character such as ⛁ besides "--". The extension will then treat any comment in line 1 as its header and replace it with the connection name as soon as the worksheet gets a connection.';
  }
  return undefined;
}

const DISMISSED_KEY = 'dismissedFormatWarning';

async function checkHeaderFormat() {
  const f = headerFormat();
  const problem = headerFormatProblem(f);
  if (!problem) return;
  log.warn(problem);
  // "Don't show again" only applies to exactly this format.
  if (ctx.globalState.get(DISMISSED_KEY) === f) return;
  const open = 'Open Setting';
  const dismiss = "Don't Show Again";
  const choice = await vscode.window.showWarningMessage(`SQL Worksheet Label: ${problem}`, open, dismiss);
  if (choice === open) {
    vscode.commands.executeCommand('workbench.action.openSettings', `${CFG}.headerFormat`);
  } else if (choice === dismiss) {
    await ctx.globalState.update(DISMISSED_KEY, f);
  }
}

/** @param {string} name */
function headerText(name) {
  return headerFormat().replace('${connection}', name.replace(/[\r\n]+/g, ' '));
}

/** Matches a header line written by us (also with an outdated connection name). */
function headerRegex() {
  const [pre, post] = headerFormat().split('${connection}');
  const esc = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${esc(pre)}.+${esc(post ?? '')}$`);
}

/**
 * @param {vscode.TextDocument} doc
 * @param {string} name
 */
async function applyHeader(doc, name) {
  const enabled = vscode.workspace.getConfiguration(CFG).get('insertHeader', true);
  if (!enabled || doc.uri.scheme !== 'untitled' || doc.isClosed) return;

  const key = doc.uri.toString();
  const desired = headerText(name);
  const line0 = doc.lineCount > 0 ? doc.lineAt(0).text : '';
  if (line0 === desired) {
    appliedHeaderFor.set(key, name);
    return;
  }

  const edit = new vscode.WorkspaceEdit();
  const wasEmpty = doc.getText().length === 0;
  if (headerRegex().test(line0) || LEGACY_HEADER_RE.test(line0)) {
    // Our own header with a different name: replace it.
    edit.replace(doc.uri, doc.lineAt(0).range, desired);
  } else {
    // If the user deleted our line for this connection, don't insert it again.
    if (appliedHeaderFor.get(key) === name) return;
    const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    edit.insert(doc.uri, new vscode.Position(0, 0), desired + eol);
  }
  appliedHeaderFor.set(key, name);
  if (!(await vscode.workspace.applyEdit(edit))) {
    log.warn(`Could not write header line: ${key}`);
    return;
  }
  // New, empty worksheet: put the cursor below the header line.
  if (wasEmpty) {
    for (const ed of vscode.window.visibleTextEditors) {
      if (ed.document === doc) {
        const p = new vscode.Position(Math.min(1, doc.lineCount - 1), 0);
        ed.selection = new vscode.Selection(p, p);
      }
    }
  }
}

module.exports = { activate, deactivate };

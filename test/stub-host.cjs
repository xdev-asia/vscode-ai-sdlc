// A `Host` (src/host.ts) for the tests of files that take one instead of the `vscode` module: it keeps everything in memory and records
// what the code asked for in `host.calls`, as [port, member, ...arguments]. A test gives its own answers in `answers`, or replaces a member.
const { join } = require('node:path');

function event() {
  const listeners = new Set();
  const subscribe = listener => { listeners.add(listener); return { dispose: () => { listeners.delete(listener); } }; };
  return { subscribe, fire: value => { for (const listener of [...listeners]) listener(value); }, get size() { return listeners.size; } };
}

function memento(start = {}) {
  const values = new Map(Object.entries(start));
  return {
    keys: () => [...values.keys()],
    get: (key, fallback) => (values.has(key) ? values.get(key) : fallback),
    async update(key, value) { if (value === undefined) values.delete(key); else values.set(key, value); }
  };
}

const levelNames = { user: 'userValue', workspace: 'workspaceValue' };

/**
 * `settings`: values by full key, or `{ defaultValue, userValue, workspaceValue, folders: { [uri]: value } }` under `levels`.
 * `folders`: [{ name, path, uri? }]; the uri is `file://<path>` when none is given. `answers`: what `notify`, `pick`, `pickMany`, `input`, `pickFile` and `openExternal`
 * give back, each a value or a function of the arguments; without one the person dismissed the question (`openExternal`: it opened).
 */
function stubHost({ settings = {}, levels = {}, folders = [], workspaceFile, trusted = true, state = {}, globalState = {}, secrets = {}, dataFolder = '/data', projectFolder = '/data/project', answers = {} } = {}) {
  const calls = [];
  const kept = new Map(Object.entries(secrets));
  const changes = { settings: event(), workspace: event(), secrets: event(), opened: event(), closed: event() };
  const setting = new Map();
  for (const [key, value] of Object.entries(settings)) setting.set(key, { userValue: value, folders: {} });
  for (const [key, value] of Object.entries(levels)) setting.set(key, { folders: {}, ...value });
  const inspect = (key, folder) => {
    const { folders: own = {}, ...found } = setting.get(key) ?? {};
    const value = folder === undefined ? undefined : own[folder];
    return { defaultValue: undefined, userValue: undefined, workspaceValue: undefined, ...found, workspaceFolderValue: value };
  };
  const listed = folders.map(({ name, path, uri = `file://${path}` }) => ({ name, path, uri, local: uri.startsWith('file:') }));
  const terminals = new Map();
  const answer = (name, args, otherwise) => {
    calls.push(['ui', name, ...args]);
    const given = answers[name];
    return Promise.resolve(given === undefined ? otherwise : typeof given === 'function' ? given(...args) : given);
  };
  const command = name => (...args) => { calls.push(['commands', name, ...args]); return Promise.resolve(); };
  const host = {
    calls, changes,
    /** The calls of one member, without its port and name. */
    asked: name => calls.filter(call => call[1] === name).map(call => call.slice(2)),
    trust(value) { trusted = value; changes.workspace.fire(); },
    settings: {
      get(key, fallback) {
        const found = inspect(key);
        for (const value of [found.workspaceValue, found.userValue, found.defaultValue]) if (value !== undefined) return value;
        return fallback;
      },
      inspect,
      async update(key, value, level, folder) {
        calls.push(['settings', 'update', key, value, level, ...(folder === undefined ? [] : [folder])]);
        if (level === 'folder' && !folder) throw new Error('The folder level needs a folder.');
        const found = setting.get(key) ?? { folders: {} };
        if (level === 'folder') found.folders = { ...found.folders, [folder]: value };
        else found[levelNames[level]] = value;
        setting.set(key, found);
        changes.settings.fire({ affects: asked => key === asked || key.startsWith(`${asked}.`) });
      },
      onDidChange: changes.settings.subscribe
    },
    workspace: {
      folders: () => listed,
      name: () => listed[0]?.name,
      workspaceFile: () => workspaceFile,
      identity: () => (workspaceFile?.startsWith('file:') ? workspaceFile : listed[0]?.uri),
      trusted: () => trusted,
      onDidChange: changes.workspace.subscribe
    },
    store: { workspaceState: memento(state), globalState: memento(globalState) },
    paths: { dataFolder: () => dataFolder, projectStorageFolder: () => projectFolder, mediaFile: (...parts) => join(__dirname, '..', 'media', ...parts) },
    terminals: {
      open(options) {
        calls.push(['terminals', 'open', options]);
        const handle = { id: `terminal-${terminals.size + 1}`, name: options.name, env: options.env };
        terminals.set(handle.id, handle);
        changes.opened.fire(handle);
        return handle;
      },
      list: () => [...terminals.values()],
      find: id => terminals.get(id),
      envOf: id => terminals.get(id)?.env,
      closeWhere(match) {
        const found = [...terminals.values()].filter(handle => handle.env && match(handle.env));
        for (const handle of found) { terminals.delete(handle.id); changes.closed.fire({ handle, exit: { reason: 'host' } }); }
        return found.length;
      },
      show: (...args) => { calls.push(['terminals', 'show', ...args]); },
      sendText: (...args) => { calls.push(['terminals', 'sendText', ...args]); },
      onDidOpen: changes.opened.subscribe,
      onDidClose: changes.closed.subscribe
    },
    ui: {
      notify: (...args) => answer('notify', args),
      pick: (...args) => answer('pick', args),
      pickMany: (...args) => answer('pickMany', args),
      input: (...args) => answer('input', args),
      progress(options, task) { calls.push(['ui', 'progress', options]); return task(new AbortController().signal, message => { calls.push(['ui', 'report', message]); }); },
      openExternal: (...args) => answer('openExternal', args, true),
      openFile: (...args) => answer('openFile', args),
      showText: (...args) => answer('showText', args),
      showDiff: (...args) => answer('showDiff', args),
      copy: (...args) => answer('copy', args),
      pickFile: (...args) => answer('pickFile', args)
    },
    secrets: {
      get: async key => kept.get(key),
      async store(key, value) { kept.set(key, value); changes.secrets.fire({ key }); },
      async delete(key) { kept.delete(key); changes.secrets.fire({ key }); },
      onDidChange: changes.secrets.subscribe
    },
    commands: Object.fromEntries(['openSettings', 'showAuditLog', 'openFolder', 'addAccount', 'openTerminal', 'checkUsage', 'knowledge', 'observe'].map(name => [name, command(name)]))
  };
  return host;
}

module.exports = { stubHost, memento };

'use strict';
// xdev-run: runs an allowed command of a Squad worker by its id and prints only the failures and a summary; the whole
// output goes to a log file. Started by the shim in the run's private folder: node xdev-run.cjs <rules file> <id> [args].
// The rules file is named by the shim, never by the environment, so a worker cannot point it elsewhere. No shell starts
// the command: the program is the one of the allowed entry, and every extra argument is one plain word.
const { spawn } = require('node:child_process');
const { closeSync, openSync, readFileSync, statSync, writeSync } = require('node:fs');
const { join } = require('node:path');

const dist = join(__dirname, '..', 'dist');
const {
  argumentProblem, commandAdvice, exitBadArgument, exitNotAllowed, exitNotFound, filterOutput, programPath
} = require(join(dist, 'xdev-run.js'));
const { launch } = require(join(dist, 'squad-worker.js'));

const say = text => process.stdout.write(`${text}\n`);

function refuse(code, text) {
  say(`xdev-run: ${text}`);
  process.exitCode = code;
}

const isFile = file => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** Reserves the next free log name: xdev-run-1.log, xdev-run-2.log, … Parallel runs never share one. */
function openLog(folder) {
  for (let n = 1; n < 100_000; n++) {
    const path = join(folder, `xdev-run-${n}.log`);
    try {
      return { path, fd: openSync(path, 'wx', 0o600) };
    } catch (error) {
      if (error && error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('no free log name');
}

function main(argv) {
  const [rulesFile, id, ...extra] = argv;
  let rules;
  try {
    rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
    if (!rules || rules.version !== 1 || !Array.isArray(rules.commands)) throw new Error('not a rules file');
  } catch {
    return refuse(exitNotAllowed, `cannot read its rules, so nothing runs. ${commandAdvice}`);
  }
  const ids = rules.commands.map(entry => `${entry.id} (${entry.text})`).join(', ') || 'none';
  const entry = typeof id === 'string' ? rules.commands.find(candidate => candidate.id === id) : undefined;
  if (!entry) {
    return refuse(exitNotAllowed, `${id === undefined ? 'no command id was given' : `${JSON.stringify(String(id).slice(0, 40))} is not a command id`}: `
      + `run xdev-run <id> with one of: ${ids}. ${commandAdvice}`);
  }
  for (const argument of extra) {
    const problem = argumentProblem(argument);
    if (problem) return refuse(exitBadArgument, `${problem} Nothing ran. ${commandAdvice}`);
  }
  const cwd = entry.cwd ? join(rules.root, ...entry.cwd.split('/')) : rules.root;
  const program = programPath(entry.program, cwd, process.env, process.platform, isFile);
  if (!program) return refuse(exitNotFound, `${entry.program} was not found on PATH, so ${entry.text} did not run.`);
  let start;
  try {
    start = launch(program, [...entry.args, ...extra], process.platform, process.env.ComSpec, { name: entry.program, setting: 'xdevAi.squad.workerAllowedCommands' });
  } catch (error) {
    return refuse(exitBadArgument, `${error.message} Nothing ran.`);
  }
  const log = openLog(rules.logs);
  const limit = Number(rules.logLimitBytes) > 0 ? Number(rules.logLimitBytes) : 20 * 1024 * 1024;
  const chunks = [];
  let size = 0;
  let cut = 0;
  const keep = chunk => {
    chunks.push(chunk);
    size += chunk.length;
    // Over the cap the start is dropped and the tail is kept.
    while (size > limit && chunks.length) {
      const over = size - limit;
      if (chunks[0].length <= over) {
        size -= chunks[0].length;
        cut += chunks.shift().length;
      } else {
        chunks[0] = chunks[0].subarray(over);
        size -= over;
        cut += over;
      }
    }
  };
  const began = Date.now();
  const child = spawn(start.command, start.args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  let failed;
  child.on('error', error => { failed = error; });
  child.on('close', (code, signal) => {
    const output = Buffer.concat(chunks).toString('utf8');
    try {
      writeSync(log.fd, output);
    } finally {
      closeSync(log.fd);
    }
    // A program that is not there: Windows reports a null code, elsewhere spawn fails with ENOENT and the code is negative.
    if (failed && (code === null || code < 0 || failed.code === 'ENOENT')) {
      say(`xdev-run: ${entry.text} could not start: ${failed.message}`);
      process.exitCode = exitNotFound;
      return;
    }
    const command = [entry.text, ...extra].join(' ');
    say(filterOutput({ command, output, exitCode: code, signal, durationMs: Date.now() - began, logPath: log.path, cutBytes: cut }));
    process.exitCode = code ?? 1;
  });
}

main(process.argv.slice(2));

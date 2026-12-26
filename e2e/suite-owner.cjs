// Runs inside the extension host of a real VS Code window (`node e2e/run.cjs owner`): product owner mode from an idea to a Release draft,
// read and pressed in the page of the Squad view itself, over the debugging port of the window (an extension cannot look into a webview).
const vscode = require('vscode');
const { existsSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { driveOwnerCard } = require('./owner-card.cjs');
const { steps, until } = require('./steps.cjs');

exports.run = async () => {
  const { step, finish } = steps();
  const { WebSocket } = require(join(process.env.XDEV_E2E_ROOT, 'node_modules', 'ws'));
  const work = process.env.XDEV_E2E_WORK;
  let page;

  /** Finds the page of the Squad view among the frames of the window, and evaluates in it. */
  async function openPage() {
    const file = join(work, 'user-data', 'DevToolsActivePort');
    await until(() => existsSync(file), 20_000, 'The debugging port');
    const [port, path] = readFileSync(file, 'utf8').trim().split('\n');
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { perMessageDeflate: false });
    await new Promise((done, failed) => { socket.once('open', done); socket.once('error', failed); });
    let last = 0;
    const waiting = new Map(), contexts = [];
    const send = (method, params = {}, sessionId) => new Promise((done, failed) => { const id = ++last; waiting.set(id, { done, failed }); socket.send(JSON.stringify({ id, method, params, sessionId })); });
    socket.on('message', data => {
      const { id, method, params, sessionId, result, error } = JSON.parse(String(data));
      if (id) { const { done, failed } = waiting.get(id); waiting.delete(id); if (error) failed(new Error(error.message)); else done(result); return; }
      if (method === 'Runtime.executionContextCreated') contexts.push({ session: sessionId, context: params.context.id });
      if (method === 'Target.attachedToTarget') void watch(params.sessionId).catch(() => undefined);
    });
    const watch = session => Promise.all([send('Runtime.enable', {}, session), send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, session)]);
    const evaluate = async ({ session, context }, expression) => {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, contextId: context, awaitPromise: true, returnByValue: true, userGesture: true }, session);
      if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
      return result.value;
    };
    for (const { targetId, type } of (await send('Target.getTargets')).targetInfos) if (type === 'page') await send('Target.attachToTarget', { targetId, flatten: true });
    const found = await until(async () => {
      // A page that VS Code is closing may never answer.
      const has = at => Promise.race([evaluate(at, `Boolean(document.getElementById('owner-card'))`).catch(() => false), new Promise(done => setTimeout(done, 2_000, false))]);
      for (const at of [...contexts]) if (await has(at)) return at;
    }, 30_000, 'The page of the Squad view');
    return { run: expression => evaluate(found, expression), close: () => socket.close() };
  }

  await step('the Workflow tab of a VS Code window shows the card of product owner mode in each of its five states', async () => {
    await vscode.extensions.getExtension('xdev-asia.xdev-ai').activate();
    const mode = vscode.workspace.getConfiguration('xdevAi.squad').get('autoApprove');
    if (mode !== 'afterRequirements') throw new Error(`the mode is ${mode}`);
    await vscode.commands.executeCommand('xdevAi.squad.workflow');
    page = await openPage();
    // Every role gets the one account with the button a new project has in Chat.
    await until(() => page.run(`(() => { const button = document.getElementById('chat-assign-all'); if (button.hidden || button.disabled) return false; button.click(); return true; })()`), 20_000, 'The button that assigns the account');
    await until(() => page.run(`document.getElementById('chat-assign-all').hidden`), 20_000, 'The assigned accounts');
    await vscode.commands.executeCommand('xdevAi.squad.workflow');
    const reopen = async () => {
      page.close();
      // Another view in the side bar: VS Code throws the page of this one away.
      await vscode.commands.executeCommand('workbench.view.explorer');
      await new Promise(done => setTimeout(done, 1_000));
      await vscode.commands.executeCommand('xdevAi.squad.workflow');
      page = await openPage();
      return page.run;
    };
    const titles = await driveOwnerCard({ run: page.run, folder: work, reopen });
    return titles.join(' → ');
  });
  page?.close();
  finish();
};

// Stands in for an AI CLI inside a pty for the pty host tests (test/daemon-pty-*.test.cjs). The first argument picks the mode:
// - echo [args...]: prints "ready COLSxROWS", "argv JSON", and for each name in XDEV_PTY_ENV_CHECK (comma separated)
//   "env NAME=set|unset"; then, in raw mode, prints "got HEX" for each input chunk, "size COLSxROWS" on a resize or on "?",
//   and the text of each input chunk as "text TEXT" when it is printable. Stays until killed.
// - lines N: prints N lines "line 000000" ..., then behaves as echo.
// - flood MB: writes MB megabytes of 100-byte lines as fast as the terminal takes them, then "flood done MS"; stays.
// - progress FILE: writes without end and keeps the count of bytes written in FILE (every 25 ms), so a test can see it stop.
// - bytes: writes "é" as its two bytes 50 ms apart and "😀" as 1 + 3 bytes 50 ms apart, then "end"; stays.
// - vi: prints Vietnamese text and emoji, then behaves as echo.
// - conpty: for the Windows test (test/daemon-windows.test.cjs): prints "ready COLSxROWS"; on the input "v" prints
//   "<<Tiếng Việt có dấu: ắ ằ ẳ ẵ ặ 😀>>"; on a resize prints "resized COLSxROWS". Stays until killed.
// - exit CODE: prints "bye" and ends with CODE.
const { writeFileSync } = require('node:fs');

const [mode = 'echo', ...rest] = process.argv.slice(2);
const out = text => process.stdout.write(text);
const size = () => {
  const [cols, rows] = process.stdout.getWindowSize ? process.stdout.getWindowSize() : [process.stdout.columns, process.stdout.rows];
  return `${cols}x${rows}`;
};
const stay = () => setInterval(() => undefined, 60_000);

function echo() {
  out(`ready ${size()}\r\n`);
  out(`argv ${JSON.stringify(rest)}\r\n`);
  for (const name of (process.env.XDEV_PTY_ENV_CHECK ?? '').split(',').filter(Boolean)) out(`env ${name}=${name in process.env ? 'set' : 'unset'}\r\n`);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on('data', chunk => {
    out(`got ${chunk.toString('hex')}\r\n`);
    const text = chunk.toString('utf8');
    if (/^[^\x00-\x1f\x7f]+$/u.test(text)) out(`text ${text}\r\n`);
    if (text.includes('?')) out(`size ${size()}\r\n`);
    if (text === '\x03') process.exit(130);
  });
  process.stdout.on('resize', () => out(`size ${size()}\r\n`));
  stay();
}

if (mode === 'echo') echo();
else if (mode === 'lines') {
  // lines N: prints N numbered lines, then behaves as echo.
  const count = Number(rest.shift() ?? 100);
  let text = '';
  for (let i = 0; i < count; i++) text += `line ${String(i).padStart(6, '0')}\r\n`;
  out(text);
  echo();
} else if (mode === 'vi') {
  out('Tiếng Việt: Xin chào, thế giới! ắằẳẵặ ơư đ 😀🚀\r\n');
  echo();
} else if (mode === 'conpty') {
  out(`ready ${size()}\r\n`);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.on('data', chunk => {
    if (chunk.toString('utf8') === 'v') out('<<Tiếng Việt có dấu: ắ ằ ẳ ẵ ặ 😀>>\r\n');
  });
  process.stdout.on('resize', () => out(`resized ${size()}\r\n`));
  stay();
} else if (mode === 'flood') {
  const total = Number(rest[0] ?? 50) * 1024 * 1024;
  const line = Buffer.from(`${'x'.repeat(98)}\r\n`);
  const chunk = Buffer.concat(Array.from({ length: 640 }, () => line));
  const started = Date.now();
  let written = 0;
  const write = () => {
    while (written < total) {
      written += chunk.length;
      if (!process.stdout.write(chunk)) return process.stdout.once('drain', write);
    }
    out(`\r\nflood done ${Date.now() - started}\r\n`);
    stay();
  };
  write();
} else if (mode === 'progress') {
  const file = rest[0];
  const chunk = Buffer.from(`${'y'.repeat(98)}\r\n`.repeat(100));
  let written = 0;
  setInterval(() => writeFileSync(file, String(written)), 25);
  const write = () => {
    // Writes in steps, so the timer above can run between them while the terminal takes the output.
    for (let i = 0; i < 16; i++) {
      written += chunk.length;
      if (!process.stdout.write(chunk)) return process.stdout.once('drain', () => setImmediate(write));
    }
    setImmediate(write);
  };
  write();
} else if (mode === 'bytes') {
  out('start\r\n');
  setTimeout(() => out(Buffer.from([0xc3])), 50);
  setTimeout(() => out(Buffer.from([0xa9])), 100);
  setTimeout(() => out(Buffer.from([0xf0])), 150);
  setTimeout(() => out(Buffer.from([0x9f, 0x98, 0x80])), 200);
  setTimeout(() => { out('\r\nend\r\n'); stay(); }, 250);
} else if (mode === 'exit') {
  out('bye\r\n');
  setTimeout(() => process.exit(Number(rest[0] ?? 0)), 100);
} else {
  out(`unknown mode ${mode}\r\n`);
  process.exit(2);
}

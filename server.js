const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { WebSocketServer } = require("ws");
const pty = require("node-pty");

const args = process.argv.slice(2);
function getArg(name) {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : null;
}

// The login shell of the user running the server, as recorded in passwd.
function passwdShell() {
  try {
    return os.userInfo().shell || null;
  } catch {
    return null;
  }
}
const PORT = parseInt(getArg("--port") || process.env.PORT || "7654", 10);
const SHELL = getArg("--shell") || process.env.SHELL || passwdShell() || "/bin/bash";
const TIMEOUT_MS = parseInt(getArg("--timeout") || "1800000", 10);

const MIME = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".mjs": "application/javascript",
  ".css": "text/css",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
};

const PUBLIC_DIR = path.join(__dirname, "public");

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  let filePath = path.join(PUBLIC_DIR, url.pathname === "/" ? "index.html" : url.pathname);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  const ext = path.extname(filePath);

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(data);
  });
});

const sessions = new Map();

const TYPE_INPUT = 0x01;
const TYPE_OUTPUT = 0x02;

function sendBinary(ws, type, data) {
  if (!ws || ws.readyState !== ws.OPEN) return;
  const buf = Buffer.from(data, "utf-8");
  const frame = Buffer.alloc(1 + buf.length);
  frame[0] = type;
  buf.copy(frame, 1);
  ws.send(frame);
}

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function hexToRgb16(hex) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const to16 = (c) => Math.round(c * 65535 / 255).toString(16).padStart(4, "0");
  return `rgb:${to16(r)}/${to16(g)}/${to16(b)}`;
}

const BEL = "\x07";
const ST = "\x1b\\";

// Replies to terminal capability queries. Shells such as fish probe the
// terminal on startup and block for ~10s when nothing answers.
const DA1_REPLY = "\x1b[?1;2c";           // primary device attributes: VT100
const KITTY_REPLY = "\x1b[?0u";            // kitty keyboard protocol: no features
const XTVERSION_REPLY = "\x1bP>|miniwerm\x1b\\";
const XTGETTCAP_REPLY = "\x1bP0+\x1b\\";   // capability not recognized

function isCsiFinal(ch) {
  return ch >= "@" && ch <= "~";
}

// Splits terminal output into the text the client should render and the
// answers the server has to send back to the PTY. `rest` holds a trailing
// incomplete sequence that has to wait for more data.
function filterTerminalOutput(buf, getBgColor) {
  let text = "";
  let reply = "";
  let i = 0;
  let rest = "";

  while (i < buf.length) {
    const esc = buf.indexOf("\x1b", i);
    if (esc === -1) {
      text += buf.slice(i);
      break;
    }
    if (esc > i) {
      text += buf.slice(i, esc);
      i = esc;
    }

    const kind = buf[i + 1];
    if (kind === undefined) {
      // Lone ESC at the end of the buffer, wait for the rest.
      rest = buf.slice(i);
      break;
    }

    if (kind === "]") {
      // OSC ... BEL | ST
      let end = buf.indexOf(BEL, i + 2);
      let term = BEL;
      if (end === -1) {
        const stEnd = buf.indexOf(ST, i + 2);
        if (stEnd === -1) {
          rest = buf.slice(i);
          break;
        }
        end = stEnd;
        term = ST;
      }
      const seq = buf.slice(i + 2, end);
      const semi = seq.indexOf(";");
      if (semi !== -1) {
        const code = seq.slice(0, semi);
        const param = seq.slice(semi + 1);
        if ((code === "10" || code === "11") && param === "?") {
          reply += `\x1b]${code};${hexToRgb16(getBgColor())}${term}`;
        } else {
          text += buf.slice(i, end + term.length);
        }
      } else {
        text += buf.slice(i, end + term.length);
      }
      i = end + term.length;
      continue;
    }

    if (kind === "P") {
      // DCS ... ST
      const end = buf.indexOf(ST, i + 2);
      if (end === -1) {
        rest = buf.slice(i);
        break;
      }
      const seq = buf.slice(i + 2, end);
      if (seq.startsWith("+q")) {
        reply += XTGETTCAP_REPLY;
      } else if (seq.startsWith(">")) {
        // Reply to our own XTVERSION query, nothing to render.
      } else {
        text += buf.slice(i, end + ST.length);
      }
      i = end + ST.length;
      continue;
    }

    if (kind === "[") {
      // CSI params intermediates final
      let j = i + 2;
      while (j < buf.length && !isCsiFinal(buf[j])) j++;
      if (j >= buf.length) {
        rest = buf.slice(i);
        break;
      }
      const params = buf.slice(i + 2, j);
      const final = buf[j];
      if (final === "c" && (params === "" || params === "0")) {
        reply += DA1_REPLY;
      } else if (final === "u" && params === "?") {
        reply += KITTY_REPLY;
      } else if (final === "q" && params.startsWith(">")) {
        reply += XTVERSION_REPLY;
      } else {
        text += buf.slice(i, j + 1);
      }
      i = j + 1;
      continue;
    }

    // ESC followed by anything else, pass through.
    text += buf.slice(i, i + 2);
    i += 2;
  }

  return { text, reply, rest };
}

const wss = new WebSocketServer({ server });

wss.on("connection", (ws, req) => {
  const ip = req.socket.remoteAddress;
  if (ip !== "127.0.0.1" && ip !== "::1" && ip !== "::ffff:127.0.0.1") {
    console.warn(`Rejected connection from non-localhost: ${ip}`);
    ws.close();
    return;
  }

  let sessionId = null;
  let session = null;

  ws.on("message", (raw) => {
    let msg = null;

    if (raw.length >= 2 && (raw[0] === TYPE_INPUT || raw[0] === TYPE_OUTPUT)) {
      // Binary frame — handled below
    } else {
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
    }

    if (!sessionId) {
      if (!msg || msg.type !== "session" || !msg.id) {
        ws.close();
        return;
      }

      sessionId = msg.id;
      const existing = sessions.get(sessionId);

      if (existing && !existing.pty.killed) {
        clearTimeout(existing.timeout);
        existing.timeout = null;
        existing.ws = ws;
        if (msg.bg) existing.bgColor = msg.bg;
        session = existing;
        send(ws, { type: "connected", id: sessionId, reconnected: true });
      } else {
        const cols = msg.cols || 80;
        const rows = msg.rows || 24;

        const ptyProcess = pty.spawn(SHELL, ["-l"], {
          name: "xterm-256color",
          cols,
          rows,
          cwd: process.env.HOME || "/",
          env: { ...process.env, TERM: "xterm-256color" },
        });

        session = { pty: ptyProcess, timeout: null, cols, rows, ws, bgColor: msg.bg || "#1e1e2e" };
        sessions.set(sessionId, session);

        let pending = "";
        let outBuf = "";
        let outTimer = null;

        function flushOutput() {
          outTimer = null;
          const s = sessions.get(sessionId);
          if (s && outBuf) sendBinary(s.ws, TYPE_OUTPUT, outBuf);
          outBuf = "";
        }

        ptyProcess.onData((data) => {
          const s = sessions.get(sessionId);
          if (!s) return;

          pending += data;
          const { text, reply, rest } = filterTerminalOutput(pending, () => s.bgColor);
          pending = rest;

          if (reply) s.pty.write(reply);
          if (!text) return;

          outBuf += text;
          if (!outTimer) {
            outTimer = setTimeout(flushOutput, 5);
          }
        });

        ptyProcess.onExit(({ exitCode, signal }) => {
          if (outTimer) { clearTimeout(outTimer); flushOutput(); }
          const s = sessions.get(sessionId);
          if (s) send(s.ws, { type: "exit", exitCode, signal });
          sessions.delete(sessionId);
        });

        send(ws, { type: "connected", id: sessionId, reconnected: false });
      }
      return;
    }

    if (!session) return;

    if (Buffer.isBuffer(raw) && raw.length > 1 && raw[0] === TYPE_INPUT) {
      session.pty.write(raw.slice(1).toString("utf-8"));
    } else if (msg.type === "input" && typeof msg.data === "string") {
      session.pty.write(msg.data);
    } else if (msg.type === "resize") {
      session.cols = msg.cols || session.cols;
      session.rows = msg.rows || session.rows;
      session.pty.resize(session.cols, session.rows);
    } else if (msg.type === "bg" && typeof msg.color === "string") {
      session.bgColor = msg.color;
    }
  });

  ws.on("close", () => {
    if (!sessionId || !session) return;

    if (session.timeout) clearTimeout(session.timeout);

    session.timeout = setTimeout(() => {
      const s = sessions.get(sessionId);
      if (s) {
        s.pty.kill();
        sessions.delete(sessionId);
      }
    }, TIMEOUT_MS);
  });
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Use --port to choose another.`);
  } else {
    console.error("Server error:", err.message);
  }
  process.exit(1);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`miniwerm running at http://localhost:${PORT}`);
  console.log(`Session timeout: ${TIMEOUT_MS / 1000}s (use --timeout to change)`);
});

function shutdown() {
  for (const [id, s] of sessions) {
    s.pty.kill();
  }
  sessions.clear();
  server.close();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err);
});

/**
 * server.js — Backend Server (zero dependencies)
 *
 * Uses ONLY Node.js built-in modules: http, path, fs, child_process.
 * No npm install needed.
 *
 * Data flow:
 *   Browser → POST /api/run → spawn C scheduler → return JSON
 *   Browser → GET  /*       → serve frontend static files
 */

const http  = require("http");
const path  = require("path");
const fs    = require("fs");
const { spawn } = require("child_process");

const PORT     = 3000;
const BINARY   = path.join(__dirname, "scheduler");
const FRONTEND = path.join(__dirname, "../frontend");

const MIME = {
  ".html": "text/html",
  ".css":  "text/css",
  ".js":   "application/javascript",
  ".json": "application/json",
  ".ico":  "image/x-icon",
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", chunk => { data += chunk; });
    req.on("end",  () => resolve(data));
    req.on("error", reject);
  });
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, {
    "Content-Type":   "application/json",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
  });
  res.end(body);
}

function serveFile(res, filePath) {
  const ext  = path.extname(filePath);
  const mime = MIME[ext] || "text/plain";
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": mime });
    res.end(data);
  });
}

async function handleRun(req, res) {
  let body;
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw);
  } catch {
    return sendJSON(res, 400, { error: "Invalid JSON in request body." });
  }

  const { processes } = body;
  if (!Array.isArray(processes) || processes.length === 0)
    return sendJSON(res, 400, { error: "No processes provided." });
  if (processes.length > 64)
    return sendJSON(res, 400, { error: "Maximum 64 processes allowed." });

  const lines = [String(processes.length)];
  for (const p of processes) {
    const name     = String(p.name || "Proc").replace(/[\s\n\r]+/g, "_").slice(0, 12);
    const burst    = Math.max(1, Math.min(99, parseInt(p.burst)    || 8));
    const priority = Math.max(1, Math.min(10, parseInt(p.priority) || 5));
    const arrive   = Math.max(0, Math.min(99, parseInt(p.arrive)   || 0));
    lines.push(`${name} ${burst} ${priority} ${arrive}`);
  }
  const stdinData = lines.join("\n") + "\n";

  let child;
  try {
    child = spawn(BINARY);
  } catch (err) {
    return sendJSON(res, 500, {
      error: "Cannot run scheduler. Did you compile it? Run: npm run build"
    });
  }

  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  child.on("error", err =>
    sendJSON(res, 500, { error: "Failed to spawn scheduler: " + err.message })
  );
  child.on("close", code => {
    if (code !== 0)
      return sendJSON(res, 500, { error: `Scheduler error (code ${code}): ${stderr}` });
    try {
      const result = JSON.parse(stdout);
      if (result.error) return sendJSON(res, 400, result);
      sendJSON(res, 200, result);
    } catch {
      sendJSON(res, 500, { error: "Scheduler produced invalid JSON." });
    }
  });

  child.stdin.write(stdinData);
  child.stdin.end();
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split("?")[0];

  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type" });
    return res.end();
  }

  if (req.method === "POST" && url === "/api/run")
    return handleRun(req, res);

  let filePath = path.join(FRONTEND, url === "/" ? "index.html" : url);
  if (!filePath.startsWith(FRONTEND)) {
    res.writeHead(403); return res.end("Forbidden");
  }
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory())
    filePath = path.join(filePath, "index.html");

  serveFile(res, filePath);
});

server.listen(PORT, () => {
  console.log("\n  Multi-Core Scheduler → http://localhost:" + PORT + "\n");
  console.log("  Press Ctrl+C to stop.\n");
});

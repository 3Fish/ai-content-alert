// Shared test helpers: a tiny HTTP server that records the last request.
"use strict";
const http = require("http");
const path = require("path");

const ROOT = path.join(__dirname, "..");

/** Starts a server; handler(req, body, res, send). Resolves to { base, last(), close() }. */
function startServer(handler) {
  let last = null;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      last = { method: req.method, url: req.url, headers: req.headers, body };
      const send = (code, obj) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(typeof obj === "string" ? obj : JSON.stringify(obj));
      };
      handler(req, body, res, send);
    });
  });
  return new Promise(resolve => srv.listen(0, "127.0.0.1", () => resolve({
    base: "http://localhost:" + srv.address().port,
    last: () => last,
    close: () => new Promise(r => { srv.closeAllConnections && srv.closeAllConnections(); srv.close(r); })
  })));
}

module.exports = { ROOT, startServer };

/* Retouch Engine client. Each app carries a copy of this one file; the fixes, prompts and services
   live in the engine, so they change without rebuilding the app. */

const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");

const socketPath = () => path.join(process.env.RETOUCH_ENGINE_DIR || path.join(os.homedir(), "Library", "Application Support", "Retouch Engine"), "engine.sock");

function request(method, route, { body, type, signal, binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const headers = body ? { "content-type": type, "content-length": Buffer.byteLength(body) } : {};
    const req = http.request({ socketPath: socketPath(), method, path: route, headers, signal }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        const data = Buffer.concat(chunks);
        if (res.statusCode === 200 && binary) return resolve(data);
        let json = null;
        try {
          json = JSON.parse(data.toString("utf8"));
        } catch {
          /* reported below */
        }
        if (res.statusCode === 200) return resolve(json);
        reject(Object.assign(new Error(json?.error || `Retouch Engine answered ${res.statusCode}.`), { code: json?.code || "FAILED", status: res.statusCode }));
      });
    });
    req.on("error", (err) => {
      if (signal?.aborted) return reject(Object.assign(new Error("Stopped."), { code: "CANCELLED", status: 499 }));
      const down = err.code === "ENOENT" || err.code === "ECONNREFUSED";
      reject(Object.assign(new Error(down ? "Retouch Engine is not running on this Mac." : `Retouch Engine: ${err.message}`), { code: "ENGINE_DOWN", status: 503 }));
    });
    req.end(body);
  });
}

const json = (method, route, data, options) => request(method, route, { ...options, body: data ? JSON.stringify(data) : undefined, type: "application/json" });

// source: { path, name } (name is the original's file name: it decides the format of the result).
async function startJob(input, { source, references = [], mask = null }) {
  const form = new FormData();
  form.append("input", JSON.stringify(input));
  form.append("source", new Blob([await fs.readFile(source.path)]), source.name);
  for (const r of references) form.append("reference", new Blob([await fs.readFile(r)]), path.basename(r));
  if (mask) form.append("mask", new Blob([mask]), "mask.txt");
  const wire = new Response(form);
  return request("POST", "/jobs", { body: Buffer.from(await wire.arrayBuffer()), type: wire.headers.get("content-type") });
}

// Waits for a job, reporting its progress; resolves with the finished job and its picture.
async function finishJob(id, { signal, onProgress } = {}) {
  const cancel = () => request("POST", `/jobs/${id}/cancel`).catch(() => {});
  if (signal?.aborted) await cancel();
  signal?.addEventListener("abort", cancel);
  try {
    for (;;) {
      const job = await request("GET", `/jobs/${id}`);
      onProgress?.(job);
      if (job.status === "done") return { job, bytes: await request("GET", `/jobs/${id}/result`, { binary: true }) };
      if (job.status !== "running") throw Object.assign(new Error(job.error?.message || "Stopped."), { code: job.error?.code || "CANCELLED" });
      await new Promise((r) => setTimeout(r, 400));
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    await request("DELETE", `/jobs/${id}`).catch(() => {});
  }
}

module.exports = {
  startJob,
  finishJob,
  get: (route) => request("GET", route),
  post: (route, data, options) => json("POST", route, data, options),
  patch: (route, data) => json("PATCH", route, data)
};

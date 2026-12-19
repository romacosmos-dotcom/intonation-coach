import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const DEFAULT_LOGS_DIR = path.resolve(__dirname, '..', 'probe_logs');
const DEFAULT_MAX_UPLOAD_BYTES = 12 * 1024 * 1024; // 12 МБ
const MAX_SAVED_REPORTS = 30;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function audioExtFromMime(mimeType) {
  const m = String(mimeType || '').toLowerCase();
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  if (m.includes('webm')) return 'webm';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('wav')) return 'wav';
  return 'bin';
}

function keysEqual(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readLimitedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        reject(Object.assign(new Error('Payload Too Large'), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function makeReportId() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rnd = crypto.randomBytes(2).toString('hex');
  return `${stamp}_${rnd}`;
}

export function createAppServer({
  publicDir = DEFAULT_PUBLIC_DIR,
  logsDir = DEFAULT_LOGS_DIR,
  uploadKey = process.env.PROBE_UPLOAD_KEY || '',
  maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
} = {}) {
  const safeRoot = path.resolve(publicDir);
  const safeLogsDir = path.resolve(logsDir);

  return http.createServer(async (req, res) => {
    const method = req.method || 'GET';
    const parsedUrl = new URL(req.url || '/', 'http://localhost');
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(parsedUrl.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    // Приём телеметрии и записи голоса пробы ИДЕЯ-1 (защищён сессионным ключом)
    if (decodedPath === '/api/probe-report') {
      if (method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
        return;
      }

      const providedKey = parsedUrl.searchParams.get('key') || req.headers['x-probe-key'] || '';
      if (!keysEqual(providedKey, uploadKey)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: invalid probe key' }));
        return;
      }

      try {
        const rawBody = await readLimitedBody(req, maxUploadBytes);
        const payload = JSON.parse(rawBody);
        if (!payload || typeof payload !== 'object') {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid JSON payload' }));
          return;
        }

        fs.mkdirSync(safeLogsDir, { recursive: true });
        const existing = fs
          .readdirSync(safeLogsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory());
        if (existing.length >= MAX_SAVED_REPORTS) {
          res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Report limit reached on Mac' }));
          return;
        }

        const reportId = makeReportId();
        const reportDir = path.join(safeLogsDir, reportId);
        fs.mkdirSync(reportDir, { recursive: true });

        let audioFile = null;
        let audioBytes = 0;
        if (payload.audio && typeof payload.audio.base64 === 'string' && payload.audio.base64.length > 0) {
          const ext = audioExtFromMime(payload.audio.mimeType);
          const audioBuf = Buffer.from(payload.audio.base64, 'base64');
          audioFile = `audio.${ext}`;
          audioBytes = audioBuf.length;
          fs.writeFileSync(path.join(reportDir, audioFile), audioBuf);
        }

        const cleanReport = {
          reportId,
          savedAt: new Date().toISOString(),
          env: payload.env || null,
          settings: payload.settings || null,
          summary: payload.summary || null,
          events: Array.isArray(payload.events) ? payload.events : [],
          frames: Array.isArray(payload.frames) ? payload.frames : [],
          audio: audioFile
            ? {
                file: audioFile,
                mimeType: payload.audio?.mimeType || 'unknown',
                bytes: audioBytes,
              }
            : { file: null, error: payload.audioError || null },
        };
        fs.writeFileSync(
          path.join(reportDir, 'report.json'),
          JSON.stringify(cleanReport, null, 2),
          'utf8'
        );

        console.log(
          `[probe-report] saved ${reportId} (frames=${cleanReport.frames.length}, audio=${audioBytes}B)`
        );
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ ok: true, reportId, audioFile, audioBytes }));
      } catch (err) {
        const status = err?.statusCode === 413 ? 413 : 400;
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Upload error' }));
      }
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    if (decodedPath === '/health') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ ok: true, probe: 'IDEIA-1', loggingReady: Boolean(uploadKey) }));
      return;
    }

    const relPath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const targetPath = path.resolve(safeRoot, relPath);

    // Жёсткая защита от выхода за пределы public/ (path traversal)
    if (targetPath !== safeRoot && !targetPath.startsWith(safeRoot + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.stat(targetPath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(targetPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(targetPath).pipe(res);
    });
  });
}

// Запуск напрямую: `node server/index.js`
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const port = Number(process.env.PORT || 4317);
  const host = process.env.HOST || '127.0.0.1';
  const uploadKey = process.env.PROBE_UPLOAD_KEY || crypto.randomBytes(8).toString('hex');
  const server = createAppServer({ uploadKey });
  server.listen(port, host, () => {
    console.log(`Intonation Coach probe listening on http://${host}:${port}`);
    console.log(`Probe upload key active (length=${uploadKey.length})`);
  });
}

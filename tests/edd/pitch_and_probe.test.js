import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { performance } from 'node:perf_hooks';

import {
  detectPitchYIN,
  compareToTarget,
  computeTotalLatencyMs,
  createEchoGuard,
  encodeWavBytes,
  formatProbeReportText,
  PitchSmoother,
  sampleReferenceContour,
  summarizeProbeFrames,
  synthesizeReferenceWavBytes,
  PROBE_CONTOUR,
} from '../../public/js/pitch-engine.js';
import { createAppServer } from '../../server/index.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

/**
 * Синтезирует реалистичный вокальный сигнал (основной тон + 2-я и 3-я гармоники),
 * чтобы по-настоящему ловить октавные ошибки детектора высоты.
 */
function synthVoiceBuffer(freqHz, sampleRate = 48000, length = 1536, phaseOffset = 0) {
  const buf = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const w = 2 * Math.PI * freqHz * t + phaseOffset;
    // Богатый тембр голоса: 2-я гармоника часто почти такая же сильная, как основная
    buf[i] =
      0.55 * Math.sin(w) +
      0.38 * Math.sin(2 * w + 0.4) +
      0.18 * Math.sin(3 * w + 1.1);
  }
  return buf;
}

function centsBetween(hzA, hzB) {
  return 1200 * Math.log2(hzA / hzB);
}

test('IDEIA1-PITCH: точное определение высоты на богатых гармониках без октавных скачков', () => {
  const sampleRate = 48000;
  const testFreqs = [110, 164.81, 220, 293.66, 329.63, 440];

  for (const targetHz of testFreqs) {
    const buf = synthVoiceBuffer(targetHz, sampleRate, 1536);
    const res = detectPitchYIN(buf, sampleRate);
    assert.equal(res.voiced, true, `Должен распознать голос на ${targetHz} Гц`);
    assert.ok(typeof res.hz === 'number' && Number.isFinite(res.hz));
    const errCents = Math.abs(centsBetween(res.hz, targetHz));
    assert.ok(
      errCents <= 15,
      `Ошибка на ${targetHz} Гц слишком велика: определено ${res.hz.toFixed(2)} Гц (${errCents.toFixed(1)} ц)`
    );
  }

  // Плавный подъезд (glissando 220 -> 330 Гц): проверяем >= 95% валидных кадров и 0 октавных скачков
  const totalFrames = 20;
  let validFrames = 0;
  let octaveJumps = 0;
  const smoother = new PitchSmoother();
  for (let k = 0; k < totalFrames; k++) {
    const frac = k / (totalFrames - 1);
    const targetHz = 220 * Math.pow(330 / 220, frac);
    const buf = synthVoiceBuffer(targetHz, sampleRate, 1536);
    const raw = detectPitchYIN(buf, sampleRate);
    const smoothed = smoother.push(raw);
    if (smoothed.voiced) {
      const err = Math.abs(centsBetween(smoothed.hz, targetHz));
      if (err > 500) octaveJumps++;
      if (err <= 25) validFrames++;
    }
  }
  assert.equal(octaveJumps, 0, 'Не должно быть ни одного октавного скачка');
  assert.ok(
    validFrames / totalFrames >= 0.95,
    `Должно быть >= 95% точных кадров на glissando, получили ${validFrames}/${totalFrames}`
  );
});

test('IDEIA1-COMPARE: честные статусы hit/low/high и автоподстройка октавы', () => {
  const targetHz = 261.63; // C4
  const tolerance = 25;

  // Ровно (+5 центов)
  const hitHz = targetHz * Math.pow(2, 5 / 1200);
  const rHit = compareToTarget(hitHz, targetHz, { toleranceCents: tolerance, octaveNormalize: true });
  assert.equal(rHit.status, 'hit');
  assert.ok(Math.abs(rHit.centsDiff - 5) < 1);

  // Ниже (-45 центов)
  const lowHz = targetHz * Math.pow(2, -45 / 1200);
  const rLow = compareToTarget(lowHz, targetHz, { toleranceCents: tolerance, octaveNormalize: true });
  assert.equal(rLow.status, 'low');
  assert.ok(rLow.centsDiff < -tolerance);

  // Выше (+45 центов)
  const highHz = targetHz * Math.pow(2, 45 / 1200);
  const rHigh = compareToTarget(highHz, targetHz, { toleranceCents: tolerance, octaveNormalize: true });
  assert.equal(rHigh.status, 'high');
  assert.ok(rHigh.centsDiff > tolerance);

  // Ровно на октаву ниже (-1200 центов)
  const octaveDownHz = targetHz / 2;
  const rOctOn = compareToTarget(octaveDownHz, targetHz, { toleranceCents: tolerance, octaveNormalize: true });
  assert.equal(rOctOn.status, 'hit', 'При octaveNormalize=true октава ниже должна считаться попаданием');
  assert.ok(Math.abs(rOctOn.centsDiff) <= 1);

  const rOctOff = compareToTarget(octaveDownHz, targetHz, { toleranceCents: tolerance, octaveNormalize: false });
  assert.equal(rOctOff.status, 'low', 'При octaveNormalize=false октава ниже должна быть low');
  assert.ok(Math.abs(rOctOff.centsDiff + 1200) < 1);
});

test('IDEIA1-LATENCY-BUDGET: расчёт кадра < 3 мс и честная формула <= 80 мс', () => {
  const sampleRate = 48000;
  const buf = synthVoiceBuffer(220, sampleRate, 1536);

  // Прогрев JIT
  for (let i = 0; i < 10; i++) detectPitchYIN(buf, sampleRate);

  const t0 = performance.now();
  const N = 100;
  for (let i = 0; i < N; i++) {
    detectPitchYIN(buf, sampleRate);
  }
  const avgMs = (performance.now() - t0) / N;
  assert.ok(avgMs < 3, `Среднее время расчёта кадра слишком велико: ${avgMs.toFixed(2)} мс (порог < 3 мс)`);

  // Проверка консервативной формулы задержки
  const latOk = computeTotalLatencyMs({
    baseLatencySec: 0.012,
    windowSize: 1536,
    sampleRate: 48000,
    renderDeltaMs: 4.5,
  });
  // 12 + 32 + 4.5 = 48.5 мс <= 80 мс
  assert.ok(Math.abs(latOk.totalMs - 48.5) < 0.2);
  assert.equal(latOk.pass, true);

  const latBad = computeTotalLatencyMs({
    baseLatencySec: 0.04,
    windowSize: 2048,
    sampleRate: 44100,
    renderDeltaMs: 12,
  });
  assert.equal(latBad.pass, false, 'Задержка > 80 мс обязана помечаться pass: false');
});

test('REG1-SILENCE-NOISE: тишина и белый шум не рисуют фантомную линию, защита от эха работает', () => {
  const sampleRate = 48000;

  // 1. Полная тишина
  const silence = new Float32Array(1536);
  const resSil = detectPitchYIN(silence, sampleRate);
  assert.equal(resSil.voiced, false);
  assert.equal(resSil.hz, null);

  // 2. Детерминированный белый шум (псевдослучайный LCG)
  let seed = 1337;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  for (let frame = 0; frame < 20; frame++) {
    const noise = new Float32Array(1536);
    for (let i = 0; i < noise.length; i++) noise[i] = nextRand() * 0.08;
    const resNoise = detectPitchYIN(noise, sampleRate);
    assert.equal(resNoise.voiced, false, `Шум на кадре ${frame} не должен распознаваться как голос`);
  }

  // 2b. Регрессия с реального iPhone: тихий голос (RMS ~0.005) должен ловиться, а комнатный пол (RMS ~0.0005) — нет
  const quietVoice = synthVoiceBuffer(200, sampleRate, 1536);
  for (let i = 0; i < quietVoice.length; i++) quietVoice[i] *= 0.01; // RMS ~0.0049
  const resQuiet = detectPitchYIN(quietVoice, sampleRate);
  assert.equal(resQuiet.voiced, true, 'Тихий голос на iPhone (RMS ~0.005) должен распознаваться');
  assert.ok(Math.abs(centsBetween(resQuiet.hz, 200)) <= 15);

  const roomFloor = synthVoiceBuffer(200, sampleRate, 1536);
  for (let i = 0; i < roomFloor.length; i++) roomFloor[i] *= 0.001; // RMS ~0.00049
  const resFloor = detectPitchYIN(roomFloor, sampleRate);
  assert.equal(resFloor.voiced, false, 'Комнатный шумовой пол (RMS ~0.0005) обязан оставаться тишиной');

  // 2c. Регрессия: кратковременный 2-кадровый октавный срыв не должен проскакивать в PitchSmoother
  const sm = new PitchSmoother();
  sm.push({ voiced: true, hz: 180, confidence: 0.98, rms: 0.01 });
  sm.push({ voiced: true, hz: 180, confidence: 0.98, rms: 0.01 });
  sm.push({ voiced: true, hz: 90, confidence: 0.9, rms: 0.01 }); // 1-й кадр срыва
  const glitch2 = sm.push({ voiced: true, hz: 90, confidence: 0.9, rms: 0.01 }); // 2-й кадр срыва
  assert.ok(
    Math.abs(centsBetween(glitch2.hz, 180)) < 50,
    `2-кадровый октавный срыв не должен ломать линию (получили ${glitch2.hz.toFixed(1)} Гц)`
  );

  // 3. Защита от эха динамика (400 мс после конца проигрывания эталона)
  const guard = createEchoGuard(400);
  assert.equal(guard.isBlocked(1000), false);
  guard.markPlaybackStart(1000);
  assert.equal(guard.isBlocked(1200), true, 'Во время проигрывания микрофон обязан быть заблокирован');
  guard.markPlaybackEnd(2000);
  assert.equal(guard.isBlocked(2200), true, 'Первые 400 мс после конца звука (эхо) микрофон заблокирован');
  assert.equal(guard.isBlocked(2401), false, 'После 400 мс тишины микрофон разблокирован');
});

test('IDEIA1-CONTOUR: серая эталонная линия плавно интерполируется без разрывов', () => {
  const mid = sampleReferenceContour(PROBE_CONTOUR, 3.0);
  assert.ok(mid.active && mid.hz > 200 && mid.hz < 400);
  const before = sampleReferenceContour(PROBE_CONTOUR, -1);
  assert.equal(before.active, false);
});

test('INVARIANTS-SAFETY: нет секретов в public/, сервер отдаёт пробу и режет path traversal', async () => {
  const publicDir = path.join(ROOT, 'public');
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
  const secretRegex = /(bot\d{8,}:[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,})/;
  for (const file of walk(publicDir)) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(secretRegex.test(content), false, `Обнаружен возможный секрет в ${file}`);
  }

  const server = createAppServer({ publicDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const fetchRaw = (urlPath) =>
    new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: urlPath }, (res) => {
          let body = '';
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
        })
        .on('error', reject);
    });

  try {
    const home = await fetchRaw('/');
    assert.equal(home.status, 200);
    assert.ok(home.body.includes('telegram-web-app.js'), 'Должен подключаться Telegram WebApp SDK');
    assert.ok(home.body.includes('pitch-canvas'), 'Должен быть canvas живого графика');

    const health = await fetchRaw('/health');
    assert.equal(health.status, 200);

    const engine = await fetchRaw('/js/pitch-engine.js');
    assert.equal(engine.status, 200);

    const appJs = await fetchRaw('/js/app.js');
    assert.equal(appJs.status, 200);

    const workletJs = await fetchRaw('/js/pitch-worklet.js');
    assert.equal(workletJs.status, 200);

    const traversal = await fetchRaw('/../package.json');
    assert.ok(traversal.status === 403 || traversal.status === 404, 'Path traversal обязан блокироваться');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('PROBE-LOG-SUMMARY: честный подсчёт p95, октавных скачков и статусов', () => {
  const frames = [
    { tMs: 0, voiced: true, smoothedHz: 261.63, status: 'hit', totalLatencyMs: 42 },
    { tMs: 50, voiced: true, smoothedHz: 262.0, status: 'hit', totalLatencyMs: 45 },
    { tMs: 100, voiced: true, smoothedHz: 524.0, status: 'high', totalLatencyMs: 48 }, // скачок +1200ц!
    { tMs: 150, voiced: true, smoothedHz: 254.0, status: 'low', totalLatencyMs: 90 }, // скачок -1253ц + латенси >80
    { tMs: 200, voiced: false, smoothedHz: null, status: 'silent', totalLatencyMs: 40 },
  ];
  const s = summarizeProbeFrames(frames);
  assert.equal(s.totalFrames, 5);
  assert.equal(s.voicedFrames, 4);
  assert.equal(s.octaveJumps, 2);
  assert.equal(s.counts.hit, 2);
  assert.equal(s.counts.low, 1);
  assert.equal(s.counts.high, 1);
  assert.equal(s.counts.silent, 1);
  assert.equal(s.latencyMaxMs, 90);
  assert.ok(s.latencyP95Ms >= 48);
});

test('PROBE-WAV-ENCODE: кодирует 16-bit моно PCM в валидный RIFF/WAVE буфер', () => {
  const chunk1 = new Int16Array([0, 1000, -1000, 32767]);
  const chunk2 = new Int16Array([-32768, 500]);
  const wav = encodeWavBytes([chunk1, chunk2], 24000);
  // 44 байта заголовка + 6 сэмплов * 2 байта = 56 байт
  assert.equal(wav.byteLength, 56);
  const header = Buffer.from(wav.buffer, wav.byteOffset, 12).toString('ascii');
  assert.equal(header.slice(0, 4), 'RIFF');
  assert.equal(header.slice(8, 12), 'WAVE');
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  assert.equal(view.getUint32(24, true), 24000, 'Sample rate в заголовке WAV');
  assert.equal(view.getUint32(40, true), 12, 'Data chunk size = 12 байт');
  assert.equal(view.getInt16(44 + 6, true), 32767);
  assert.equal(view.getInt16(44 + 8, true), -32768);
});

test('PROBE-REF-AUDIO: синтез WAV эталона валиден, без клиппинга и попадает в ноты контура', () => {
  const sr = 24000;
  const wav = synthesizeReferenceWavBytes(PROBE_CONTOUR, sr);
  const expectedSamples = Math.round(PROBE_CONTOUR.durationSec * sr);
  assert.equal(wav.byteLength, 44 + expectedSamples * 2);
  const hdr = Buffer.from(wav.buffer, wav.byteOffset, 12).toString('ascii');
  assert.equal(hdr.slice(0, 4), 'RIFF');
  assert.equal(hdr.slice(8, 12), 'WAVE');

  // Проверяем уровень и отсутствие клиппинга + точную частоту на t=0.7s (C4=261.63) и t=4.4s (G4=392.0)
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let peak = 0;
  for (let i = 0; i < expectedSamples; i += 8) {
    const v = Math.abs(view.getInt16(44 + i * 2, true)) / 32768;
    if (v > peak) peak = v;
  }
  assert.ok(peak >= 0.15 && peak <= 0.75, `Пик эталона должен быть комфортным [0.15..0.75], получили ${peak.toFixed(3)}`);

  const readSlice = (sec) => {
    const start = Math.floor(sec * sr);
    const buf = new Float32Array(768);
    for (let i = 0; i < buf.length; i++) {
      buf[i] = view.getInt16(44 + (start + i) * 2, true) / 32768;
    }
    return buf;
  };

  const c4 = detectPitchYIN(readSlice(0.7), sr);
  assert.equal(c4.voiced, true);
  assert.ok(Math.abs(centsBetween(c4.hz, 261.63)) <= 10, `На 0.7с ожидали C4 261.63 Гц, получили ${c4.hz}`);

  const g4 = detectPitchYIN(readSlice(4.4), sr);
  assert.equal(g4.voiced, true);
  assert.ok(Math.abs(centsBetween(g4.hz, 392.0)) <= 10, `На 4.4с ожидали G4 392.0 Гц, получили ${g4.hz}`);
});

test('PAGES-RELATIVE-PATHS: пути в public/ относительные и работают из подпапки GitHub Pages', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'app.js'), 'utf8');
  assert.equal(html.includes('href="/styles.css"'), false, 'styles.css должен быть относительным (./styles.css)');
  assert.equal(html.includes('src="/js/app.js"'), false, 'app.js должен быть относительным (./js/app.js)');
  assert.equal(appJs.includes("addModule('/js/pitch-worklet.js')"), false, 'pitch-worklet.js должен загружаться относительно import.meta.url');
  assert.ok(html.includes('./styles.css'));
  assert.ok(html.includes('./js/app.js'));
  assert.ok(appJs.includes('pitch-worklet.js'));
});

test('PROBE-TEXT-REPORT: форматирует понятную сводку пробы для копирования с GitHub Pages', () => {
  const text = formatProbeReportText({
    env: { inTelegram: true, tgPlatform: 'ios' },
    settings: { captureMode: 'Worklet', audioContext: { sampleRate: 48000 } },
    summary: {
      durationSec: 12.4,
      voicedFrames: 240,
      totalFrames: 300,
      latencyP95Ms: 39.7,
      passLatency80ms: true,
      octaveJumps: 0,
      counts: { hit: 140, low: 60, high: 40, silent: 60 },
    },
    events: [{ tMs: 0, type: 'mic_started' }],
  });
  assert.ok(text.includes('TG (ios)'));
  assert.ok(text.includes('Worklet'));
  assert.ok(text.includes('39.7 мс'));
  assert.ok(text.includes('ошибок: нет'));

  const textWithErr = formatProbeReportText({
    env: { inTelegram: true, tgPlatform: 'ios' },
    settings: { captureMode: 'Analyser', audioContext: { sampleRate: 48000 } },
    summary: { durationSec: 0, voicedFrames: 0, totalFrames: 0, latencyP95Ms: 0, passLatency80ms: false, octaveJumps: 0 },
    events: [
      { tMs: 10, type: 'worklet_fallback', detail: 'addModule_err' },
      { tMs: 20, type: 'mic_error', detail: { name: 'NotAllowedError' } },
    ],
  });
  assert.ok(textWithErr.includes('worklet_fallback(addModule_err)'));
  assert.ok(textWithErr.includes('mic_error(NotAllowedError)'));
});

test('PROBE-LOG-AUTH: приём лога и аудио защищён ключом, лимитом размера и сохраняет на диск', async () => {
  const tmpLogsDir = fs.mkdtempSync(path.join(ROOT, '.edd_tmp_logs_'));
  const uploadKey = 'test-secret-key-99';
  const server = createAppServer({
    publicDir: path.join(ROOT, 'public'),
    logsDir: tmpLogsDir,
    uploadKey,
    maxUploadBytes: 2048,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const postJson = (urlPath, payload) =>
    new Promise((resolve, reject) => {
      const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: urlPath,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(data),
          },
        },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, body }));
        }
      );
      req.on('error', reject);
      req.write(data);
      req.end();
    });

  try {
    // 1. Без ключа -> 403
    const noKey = await postJson('/api/probe-report', { summary: { ok: true } });
    assert.equal(noKey.status, 403);

    // 2. Неверный ключ -> 403
    const badKey = await postJson('/api/probe-report?key=wrong', { summary: { ok: true } });
    assert.equal(badKey.status, 403);

    // 3. Превышение лимита размера -> 413
    const tooBig = await postJson(
      `/api/probe-report?key=${uploadKey}`,
      JSON.stringify({ padding: 'x'.repeat(3000) })
    );
    assert.equal(tooBig.status, 413);

    // 4. Валидный отчёт + аудио -> 200 и файлы реально на диске
    const fakeAudioB64 = Buffer.from('RIFF_FAKE_AUDIO_BYTES').toString('base64');
    const okRes = await postJson(`/api/probe-report?key=${uploadKey}`, {
      env: { platform: 'ios', inTelegram: true },
      summary: { totalFrames: 10, latencyP95Ms: 44 },
      events: [{ tMs: 0, type: 'mic_started' }],
      frames: [{ tMs: 10, voiced: true, smoothedHz: 261.6 }],
      audio: { mimeType: 'audio/mp4', base64: fakeAudioB64 },
    });
    assert.equal(okRes.status, 200);
    const parsed = JSON.parse(okRes.body);
    assert.equal(parsed.ok, true);
    assert.ok(parsed.reportId);

    const savedDir = path.join(tmpLogsDir, parsed.reportId);
    assert.equal(fs.existsSync(path.join(savedDir, 'report.json')), true);
    assert.equal(fs.existsSync(path.join(savedDir, 'audio.m4a')), true);
    const savedAudio = fs.readFileSync(path.join(savedDir, 'audio.m4a'), 'utf8');
    assert.equal(savedAudio, 'RIFF_FAKE_AUDIO_BYTES');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpLogsDir, { recursive: true, force: true });
  }
});

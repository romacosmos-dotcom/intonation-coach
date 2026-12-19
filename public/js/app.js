import {
  DEFAULT_HOP_SIZE,
  DEFAULT_WINDOW_SIZE,
  PROBE_CONTOUR,
  PitchSmoother,
  compareToTarget,
  computeTotalLatencyMs,
  createEchoGuard,
  detectPitchYIN,
  encodeWavBytes,
  formatProbeReportText,
  hzToSemitones,
  percentile95,
  sampleReferenceContour,
  summarizeProbeFrames,
  synthesizeReferenceWavBytes,
} from './pitch-engine.js';

const COLORS = {
  hit: '#4ADE80',
  low: '#FBBF24',
  high: '#FB7185',
  refLine: 'rgba(226, 232, 240, 0.48)',
  refCorridor: 'rgba(203, 213, 225, 0.085)',
  grid: 'rgba(255, 255, 255, 0.04)',
  cursor: 'rgba(255, 255, 255, 0.24)',
};

const WINDOW_HISTORY_SEC = 2.4; // прошлое слева от курсора
const WINDOW_FUTURE_SEC = 4.0; // будущее справа от курсора
const TOLERANCE_CENTS = 25;
const URL_PARAMS = new URLSearchParams(window.location.search);
const IS_DEMO_MODE = URL_PARAMS.get('demo') === '1';
const PROBE_UPLOAD_KEY = URL_PARAMS.get('key') || '';
const MAX_LOG_FRAMES = 4000;

// Элементы интерфейса
const canvas = document.getElementById('pitch-canvas');
const ctx = canvas.getContext('2d');
const studioDot = document.getElementById('studio-dot');
const statusPill = document.getElementById('status-pill');
const stageHint = document.getElementById('stage-hint');
const metricLatency = document.getElementById('metric-latency');
const metricCents = document.getElementById('metric-cents');
const metricEnv = document.getElementById('metric-env');

const btnSing = document.getElementById('btn-sing');
const btnListen = document.getElementById('btn-listen');
const btnReset = document.getElementById('btn-reset');
const toggleOctave = document.getElementById('toggle-octave');
const toggleLoop = document.getElementById('toggle-loop');

const errorOverlay = document.getElementById('error-overlay');
const errorTitle = document.getElementById('error-title');
const errorDesc = document.getElementById('error-desc');
const btnRetryMic = document.getElementById('btn-retry-mic');
const btnCopyUrl = document.getElementById('btn-copy-url');

const uploadBar = document.getElementById('upload-bar');
const uploadText = document.getElementById('upload-text');
const btnCopyReport = document.getElementById('btn-copy-report');
const btnDownloadWav = document.getElementById('btn-download-wav');
const btnRetryUpload = document.getElementById('btn-retry-upload');
const refAudioEl = document.getElementById('ref-audio');

// Состояние пробы
const state = {
  contour: PROBE_CONTOUR,
  isSinging: false,
  isListening: false,
  playheadSec: 0,
  lastTickMs: 0,
  trail: [], // { t, semitones, status, centsDiff }
  latestVoice: null,
  audioCtx: null,
  micStream: null,
  workletNode: null,
  workletLoaded: false,
  analyserNode: null,
  analyserRawBuf: null,
  analyserBuf: null,
  captureMode: '—',
  smoother: new PitchSmoother(),
  echoGuard: createEchoGuard(400),
  latencySamples: [],
  pendingFrameAtMs: null,
  pendingFrameLog: null,
  synthNodes: null,
  synthTimerId: null,
  refAudioUrl: null,
  demoVoiceNodes: null,
  demoTimerId: null,
  // Телеметрия и аудиозапись для отправки на Mac
  sessionStartedAtMs: 0,
  lastFrameLoggedAtMs: 0,
  logEvents: [],
  logFrames: [],
  micSettings: null,
  mediaRecorder: null,
  recordedChunks: [],
  recordedMimeType: '',
  pcmWavChunks: [],
  pcmWavSamples: 0,
  pcmWavSampleRate: 24000,
  pcmFirstFrameCaptured: false,
  audioRecordError: null,
  lastUploadPayload: null,
  lastReportText: '',
  lastWavBlobUrl: null,
};

function getEnvInfo() {
  const tg = window.Telegram?.WebApp;
  const inTelegram = Boolean(tg && tg.initData !== undefined && tg.platform && tg.platform !== 'unknown');
  return {
    inTelegram,
    tgPlatform: tg?.platform || null,
    tgVersion: tg?.version || null,
    tgColorScheme: tg?.colorScheme || null,
    tgViewportHeight: tg?.viewportHeight || null,
    isDemoMode: IS_DEMO_MODE,
    isSecureContext: window.isSecureContext,
    userAgent: navigator.userAgent,
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
  };
}

function logEvent(type, detail = null) {
  const tMs = state.sessionStartedAtMs ? Math.round(performance.now() - state.sessionStartedAtMs) : 0;
  state.logEvents.push(detail ? { tMs, type, detail } : { tMs, type });
}

function setUploadBar(stateKey, text, { showRetry = false, showCopy = false, showWav = false } = {}) {
  uploadBar.classList.remove('hidden');
  uploadBar.dataset.state = stateKey;
  uploadText.textContent = text;
  btnRetryUpload.classList.toggle('hidden', !showRetry);
  btnCopyReport.classList.toggle('hidden', !showCopy);
  btnDownloadWav.classList.toggle('hidden', !showWav);
}

// Инициализация Telegram Mini App (если открыто внутри Telegram)
function initTelegram() {
  const tg = window.Telegram?.WebApp;
  const inTelegram = Boolean(tg && tg.initData !== undefined && tg.platform && tg.platform !== 'unknown');
  if (tg) {
    try {
      tg.ready();
      tg.expand();
      tg.setHeaderColor?.('#0C0E13');
      tg.setBackgroundColor?.('#0C0E13');
    } catch {
      // Игнорируем в обычном браузере
    }
  }
  metricEnv.textContent = inTelegram ? `TG (${tg.platform})` : IS_DEMO_MODE ? 'Демо-поток' : 'Браузер';
  if (IS_DEMO_MODE) {
    btnSing.textContent = 'Запустить демо-голос';
  }
  if (PROBE_UPLOAD_KEY) {
    setUploadBar('idle', 'Автозапись лога и звука готова — нажми «Включить микрофон», потом «Остановить»');
  }
}

function setStatus(stateKey, text) {
  statusPill.dataset.state = stateKey;
  statusPill.textContent = text;
}

function showError(title, desc) {
  errorTitle.textContent = title;
  errorDesc.textContent = desc;
  errorOverlay.classList.remove('hidden');
}

function hideError() {
  errorOverlay.classList.add('hidden');
}

function resizeCanvas() {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.max(1, Math.floor(rect.width * dpr));
  canvas.height = Math.max(1, Math.floor(rect.height * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function semitoneToY(semi, height) {
  const padTop = 26;
  const padBottom = 30;
  const usable = Math.max(40, height - padTop - padBottom);
  const { minSemitones, maxSemitones } = state.contour;
  const norm = (semi - minSemitones) / (maxSemitones - minSemitones);
  return padTop + (1 - norm) * usable;
}

function timeToX(tSec, width) {
  const totalSpan = WINDOW_HISTORY_SEC + WINDOW_FUTURE_SEC;
  const cursorRatio = WINDOW_HISTORY_SEC / totalSpan;
  const pxPerSec = width / totalSpan;
  return cursorRatio * width + (tSec - state.playheadSec) * pxPerSec;
}

function processAudioBuffer(floatBuffer, arrivedAtMs) {
  const nowMs = performance.now();
  if (!state.isSinging || state.echoGuard.isBlocked(nowMs)) {
    state.latestVoice = null;
    return;
  }

  const sampleRate = state.audioCtx?.sampleRate || 48000;
  const raw = detectPitchYIN(floatBuffer, sampleRate);
  const smoothed = state.smoother.push(raw);
  const ref = sampleReferenceContour(state.contour, state.playheadSec);
  const targetHz = ref.active ? ref.hz : state.contour.baseHz;

  if (!smoothed.voiced) {
    state.latestVoice = null;
    setStatus('idle', 'Тишина');
    metricCents.textContent = 'Тишина';
    state.pendingFrameAtMs = arrivedAtMs;
    state.pendingFrameLog = {
      tMs: Math.round(nowMs - state.sessionStartedAtMs),
      playheadSec: Number(state.playheadSec.toFixed(3)),
      refHz: Number(targetHz.toFixed(2)),
      rawHz: null,
      smoothedHz: null,
      voiced: false,
      confidence: 0,
      rms: Number((raw.rms || 0).toFixed(4)),
      centsDiff: null,
      status: 'silent',
    };
    return;
  }

  const cmp = compareToTarget(smoothed.hz, targetHz, {
    toleranceCents: TOLERANCE_CENTS,
    octaveNormalize: toggleOctave.checked,
  });

  const displayHz = cmp.normalizedVoiceHz || smoothed.hz;
  const displaySemi = hzToSemitones(displayHz, state.contour.baseHz);

  state.latestVoice = {
    t: state.playheadSec,
    semitones: displaySemi,
    status: cmp.status,
    centsDiff: cmp.centsDiff,
  };
  state.trail.push(state.latestVoice);
  if (state.trail.length > 600) {
    state.trail.splice(0, state.trail.length - 600);
  }

  const roundedCents = Math.round(cmp.centsDiff);
  const sign = roundedCents > 0 ? '+' : '';
  metricCents.textContent = `${sign}${roundedCents} ц`;

  if (cmp.status === 'hit') {
    setStatus('hit', 'В точку');
  } else if (cmp.status === 'low') {
    setStatus('low', '↑ Чуть выше');
  } else {
    setStatus('high', '↓ Чуть ниже');
  }

  state.pendingFrameAtMs = arrivedAtMs;
  state.pendingFrameLog = {
    tMs: Math.round(nowMs - state.sessionStartedAtMs),
    playheadSec: Number(state.playheadSec.toFixed(3)),
    refHz: Number(targetHz.toFixed(2)),
    rawHz: raw.hz ? Number(raw.hz.toFixed(2)) : null,
    smoothedHz: Number(smoothed.hz.toFixed(2)),
    voiced: true,
    confidence: Number((smoothed.confidence || 0).toFixed(3)),
    rms: Number((smoothed.rms || 0).toFixed(4)),
    centsDiff: Number(cmp.centsDiff.toFixed(1)),
    status: cmp.status,
  };
}

function recordLatencySample(frameDoneMs) {
  if (state.pendingFrameAtMs === null || !state.audioCtx) return;
  const renderDeltaMs = Math.max(0, frameDoneMs - state.pendingFrameAtMs);
  state.pendingFrameAtMs = null;

  const lat = computeTotalLatencyMs({
    baseLatencySec: state.audioCtx.baseLatency,
    windowSize: DEFAULT_WINDOW_SIZE,
    sampleRate: state.audioCtx.sampleRate,
    renderDeltaMs,
    thresholdMs: 80,
  });

  state.latencySamples.push(lat.totalMs);
  if (state.latencySamples.length > 150) {
    state.latencySamples.shift();
  }

  const p95 = percentile95(state.latencySamples);
  const pass = p95 <= 80;
  metricLatency.textContent = `${Math.round(p95)} мс ${pass ? '✓' : '!'}`;
  metricLatency.className = `metric-value ${pass ? 'ok' : 'warn'}`;

  // Сохраняем кадр в телеметрию (с ограничением частоты ~50 Гц и лимитом MAX_LOG_FRAMES)
  if (
    state.pendingFrameLog &&
    state.logFrames.length < MAX_LOG_FRAMES &&
    frameDoneMs - state.lastFrameLoggedAtMs >= 18
  ) {
    state.lastFrameLoggedAtMs = frameDoneMs;
    state.logFrames.push({
      ...state.pendingFrameLog,
      renderDeltaMs: Number(renderDeltaMs.toFixed(2)),
      totalLatencyMs: Number(lat.totalMs.toFixed(1)),
    });
  }
  state.pendingFrameLog = null;
}

async function ensureAudioContext() {
  if (!state.audioCtx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new AudioCtx({ latencyHint: 'interactive' });
  }
  if (state.audioCtx.state === 'suspended') {
    await state.audioCtx.resume();
  }
  return state.audioCtx;
}

function capturePcmChunkForWav(floatBuffer, isFirstFrame) {
  if (!state.isSinging) return;
  // Лимит 90 секунд при ~24 кГц (~4.3 МБ WAV, легко укладывается в лимит 12 МБ)
  const maxSamples = state.pcmWavSampleRate * 90;
  if (state.pcmWavSamples >= maxSamples) return;

  const slice = isFirstFrame
    ? floatBuffer
    : floatBuffer.subarray(Math.max(0, floatBuffer.length - DEFAULT_HOP_SIZE));
  const outLen = Math.floor(slice.length / 2);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const avg = 0.5 * (slice[i * 2] + slice[i * 2 + 1]);
    const clamped = Math.max(-1, Math.min(1, avg));
    out[i] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  }
  state.pcmWavChunks.push(out);
  state.pcmWavSamples += outLen;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function startAudioRecording(stream, usePcmWav) {
  state.recordedChunks = [];
  state.recordedMimeType = '';
  state.pcmWavChunks = [];
  state.pcmWavSamples = 0;
  state.pcmFirstFrameCaptured = false;
  state.audioRecordError = null;

  if (usePcmWav) {
    state.pcmWavSampleRate = Math.round((state.audioCtx?.sampleRate || 48000) / 2);
    state.recordedMimeType = 'audio/wav';
    logEvent('audio_record_started', {
      mode: 'pcm_wav',
      sampleRate: state.pcmWavSampleRate,
    });
    return;
  }

  if (typeof window.MediaRecorder === 'undefined') {
    state.audioRecordError = 'MediaRecorder не поддерживается в этом WebView';
    logEvent('audio_record_unsupported', state.audioRecordError);
    return;
  }

  // Сначала webm/opus (стабилен в Chrome/Android), затем mp4 (для iOS Safari/WebKit)
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4',
  ];
  let chosenMime = '';
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c)) {
        chosenMime = c;
        break;
      }
    } catch {
      // пропускаем
    }
  }

  try {
    const opts = chosenMime
      ? { mimeType: chosenMime, audioBitsPerSecond: 64000 }
      : { audioBitsPerSecond: 64000 };
    const recorder = new MediaRecorder(stream, opts);
    state.recordedMimeType = recorder.mimeType || chosenMime || 'audio/webm';
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) state.recordedChunks.push(ev.data);
    };
    recorder.onerror = (ev) => {
      state.audioRecordError = ev?.error?.message || 'MediaRecorder error';
      logEvent('audio_record_error', state.audioRecordError);
    };
    recorder.start(500);
    state.mediaRecorder = recorder;
    logEvent('audio_record_started', { mode: 'media_recorder', mimeType: state.recordedMimeType });
  } catch (err) {
    state.audioRecordError = `${err?.name || 'Error'}: ${err?.message || 'failed to start MediaRecorder'}`;
    logEvent('audio_record_error', state.audioRecordError);
    state.mediaRecorder = null;
  }
}

function stopAudioRecordingBlob() {
  return new Promise((resolve) => {
    const rec = state.mediaRecorder;
    state.mediaRecorder = null;
    if (!rec || rec.state === 'inactive') {
      if (state.recordedChunks.length > 0) {
        resolve(new Blob(state.recordedChunks, { type: state.recordedMimeType || 'audio/webm' }));
      } else {
        resolve(null);
      }
      return;
    }

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (state.recordedChunks.length > 0) {
        resolve(new Blob(state.recordedChunks, { type: state.recordedMimeType || 'audio/webm' }));
      } else {
        resolve(null);
      }
    };

    rec.onstop = finish;
    setTimeout(finish, 1200);
    try {
      rec.stop();
    } catch {
      finish();
    }
  });
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const str = String(reader.result || '');
      const comma = str.indexOf(',');
      resolve(comma >= 0 ? str.slice(comma + 1) : str);
    };
    reader.onerror = () => reject(reader.error || new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

async function sendProbePayload(payload) {
  if (!PROBE_UPLOAD_KEY) return;
  state.lastUploadPayload = payload;
  setUploadBar('idle', 'Отправляю лог и звук на твой Mac…');

  try {
    const res = await fetch(`/api/probe-report?key=${encodeURIComponent(PROBE_UPLOAD_KEY)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const p95Text = payload.summary?.latencyP95Ms ? `p95: ${payload.summary.latencyP95Ms} мс` : 'без кадров';
    const audioText = data.audioBytes ? `звук ${Math.round(data.audioBytes / 1024)} КБ` : 'без аудио';
    setUploadBar(
      'ok',
      `✓ Сохранено на Mac (${data.reportId} · ${p95Text} · ${audioText}) — можно писать «готово»`
    );
  } catch (err) {
    setUploadBar('error', `Не удалось отправить на Mac: ${err?.message || 'ошибка сети'}`, {
      showRetry: true,
      showCopy: Boolean(state.lastReportText),
      showWav: Boolean(state.lastWavBlobUrl),
    });
  }
}

async function finalizeAndUploadSession(reason) {
  logEvent('session_finished', { reason });

  let audioPayload = null;
  let wavBlob = null;
  if (state.pcmWavSamples > 0) {
    try {
      const wavBytes = encodeWavBytes(state.pcmWavChunks, state.pcmWavSampleRate);
      wavBlob = new Blob([wavBytes], { type: 'audio/wav' });
      if (PROBE_UPLOAD_KEY) {
        audioPayload = { mimeType: 'audio/wav', base64: bytesToBase64(wavBytes) };
      }
    } catch (err) {
      state.audioRecordError = `wav_encode: ${err?.message || 'failed'}`;
    }
  } else {
    const audioBlob = await stopAudioRecordingBlob();
    if (audioBlob && audioBlob.size > 0) {
      wavBlob = audioBlob;
      if (PROBE_UPLOAD_KEY) {
        try {
          const base64 = await blobToBase64(audioBlob);
          audioPayload = { mimeType: audioBlob.type || state.recordedMimeType, base64 };
        } catch (err) {
          state.audioRecordError = `base64: ${err?.message || 'failed'}`;
        }
      }
    }
  }

  if (state.lastWavBlobUrl) {
    URL.revokeObjectURL(state.lastWavBlobUrl);
    state.lastWavBlobUrl = null;
  }
  if (wavBlob) {
    state.lastWavBlobUrl = URL.createObjectURL(wavBlob);
  }

  const summary = summarizeProbeFrames(state.logFrames);
  const payload = {
    env: getEnvInfo(),
    settings: {
      captureMode: state.captureMode,
      audioContext: state.audioCtx
        ? {
            sampleRate: state.audioCtx.sampleRate,
            baseLatency: state.audioCtx.baseLatency ?? null,
            outputLatency: state.audioCtx.outputLatency ?? null,
            state: state.audioCtx.state,
          }
        : null,
      micTrack: state.micSettings,
      toggles: {
        octaveNormalize: toggleOctave.checked,
        loop: toggleLoop.checked,
        toleranceCents: TOLERANCE_CENTS,
      },
    },
    summary,
    events: state.logEvents,
    frames: state.logFrames,
    audio: audioPayload,
    audioError: state.audioRecordError,
  };

  state.lastReportText = formatProbeReportText(payload);

  if (PROBE_UPLOAD_KEY) {
    await sendProbePayload(payload);
  } else {
    const p95Text = summary.latencyP95Ms ? `p95: ${summary.latencyP95Ms} мс ${summary.passLatency80ms ? '✓' : '!'}` : 'нет кадров';
    setUploadBar('ok', `Готово · ${p95Text} · ${summary.durationSec}с`, {
      showCopy: true,
      showWav: Boolean(state.lastWavBlobUrl),
    });
  }
}

function ensureReferenceAudioReady() {
  if (!refAudioEl) return false;
  if (!state.refAudioUrl) {
    const wavBytes = synthesizeReferenceWavBytes(state.contour, 24000);
    const blob = new Blob([wavBytes], { type: 'audio/wav' });
    state.refAudioUrl = URL.createObjectURL(blob);
    refAudioEl.src = state.refAudioUrl;
    refAudioEl.load();
  }
  return true;
}

function stopListening() {
  if (state.synthTimerId) {
    clearTimeout(state.synthTimerId);
    state.synthTimerId = null;
  }
  if (refAudioEl && !refAudioEl.paused) {
    try {
      refAudioEl.pause();
      refAudioEl.currentTime = 0;
    } catch {
      // уже остановлен
    }
  }
  if (state.synthNodes) {
    try {
      const { osc, gain } = state.synthNodes;
      const now = state.audioCtx?.currentTime || 0;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setTargetAtTime(0.0001, now, 0.03);
      osc.stop(now + 0.08);
    } catch {
      // уже остановлен
    }
    state.synthNodes = null;
  }
  if (state.isListening) {
    state.isListening = false;
    state.echoGuard.markPlaybackEnd(performance.now());
  }
  btnListen.classList.remove('active');
  btnListen.textContent = 'Послушать эталон';
  studioDot.classList.remove('listening');
  if (!state.isSinging) setStatus('idle', 'Готов');
}

function startWebAudioFallbackListening() {
  ensureAudioContext()
    .then((audioCtx) => {
      const osc = audioCtx.createOscillator();
      const filter = audioCtx.createBiquadFilter();
      const gain = audioCtx.createGain();
      osc.type = 'triangle';
      filter.type = 'lowpass';
      filter.frequency.value = 1100;

      const t0 = audioCtx.currentTime + 0.04;
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(0.24, t0 + 0.25);

      const steps = Math.floor(state.contour.durationSec / 0.04);
      for (let i = 0; i <= steps; i++) {
        const t = i * 0.04;
        const sample = sampleReferenceContour(state.contour, t);
        if (sample.active && sample.hz) {
          osc.frequency.setValueAtTime(sample.hz, t0 + t);
        }
      }

      const endAt = t0 + state.contour.durationSec;
      gain.gain.setValueAtTime(0.24, endAt - 0.25);
      gain.gain.linearRampToValueAtTime(0.0001, endAt);

      osc.connect(filter);
      filter.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(t0);
      osc.stop(endAt + 0.05);
      state.synthNodes = { osc, gain };

      state.synthTimerId = setTimeout(() => {
        stopListening();
        state.playheadSec = 0;
        setStatus('idle', 'Теперь спой сам');
      }, state.contour.durationSec * 1000 + 80);
    })
    .catch((err) => {
      logEvent('ref_audio_fallback_error', err?.message || 'failed');
      stopListening();
      setStatus('idle', 'Нажми ещё раз');
    });
}

function startListening() {
  if (state.isListening) {
    stopListening();
    return;
  }
  // Режим без наушников (REG-1): выключаем микрофон БЕЗ await до .play(),
  // чтобы не потерять iOS user gesture при запуске звука.
  if (state.isSinging) {
    void stopSinging({ upload: true, reason: 'switched_to_listen' });
  }

  state.isListening = true;
  state.playheadSec = 0;
  state.lastTickMs = performance.now();
  state.echoGuard.markPlaybackStart();
  stageHint.classList.add('faded');
  studioDot.classList.add('listening');
  btnListen.classList.add('active');
  btnListen.textContent = 'Стоп эталон';
  setStatus('listening', 'Слушаем эталон');

  // Пытаемся выставить iOS AudioSession в playback (если браузер поддерживает)
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
  } catch {
    // не поддерживается
  }

  if (ensureReferenceAudioReady()) {
    try {
      if (refAudioEl.readyState > 0 && refAudioEl.currentTime > 0) {
        refAudioEl.currentTime = 0;
      }
      const playPromise = refAudioEl.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch((err) => {
          logEvent('ref_audio_play_rejected', err?.message || 'rejected');
          if (state.isListening) startWebAudioFallbackListening();
        });
      }
      return;
    } catch (err) {
      logEvent('ref_audio_play_error', err?.message || 'error');
    }
  }

  startWebAudioFallbackListening();
}

async function requestMicStream() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error('Этот браузер не поддерживает доступ к микрофону (getUserMedia).');
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
      video: false,
    });
  } catch (firstErr) {
    if (firstErr?.name === 'OverconstrainedError' || firstErr?.name === 'TypeError') {
      logEvent('mic_constraints_fallback', firstErr?.name);
      return await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
    throw firstErr;
  }
}

function createDemoVoiceStream(audioCtx) {
  const dest = audioCtx.createMediaStreamDestination();
  const osc1 = audioCtx.createOscillator();
  const osc2 = audioCtx.createOscillator();
  const gain1 = audioCtx.createGain();
  const gain2 = audioCtx.createGain();
  const master = audioCtx.createGain();

  osc1.type = 'sine';
  osc2.type = 'sine';
  gain1.gain.value = 0.55;
  gain2.gain.value = 0.35;
  master.gain.value = 0.28;

  osc1.connect(gain1);
  osc2.connect(gain2);
  gain1.connect(master);
  gain2.connect(master);
  master.connect(dest);

  osc1.start();
  osc2.start();

  const updateFreq = () => {
    const t = state.playheadSec;
    const ref = sampleReferenceContour(state.contour, t);
    const now = audioCtx.currentTime;
    if (!ref.active || !ref.hz || t >= 8.6) {
      master.gain.setTargetAtTime(0.0, now, 0.015);
      return;
    }
    let centsOffset = 0;
    if (t >= 2.2 && t < 4.6) centsOffset = -45;
    else if (t >= 4.6 && t < 7.0) centsOffset = 45;
    const hz = ref.hz * Math.pow(2, centsOffset / 1200);
    osc1.frequency.setTargetAtTime(hz, now, 0.012);
    osc2.frequency.setTargetAtTime(hz * 2, now, 0.012);
    master.gain.setTargetAtTime(0.28, now, 0.015);
  };

  updateFreq();
  state.demoTimerId = setInterval(updateFreq, 25);
  state.demoVoiceNodes = { osc1, osc2, master };
  return dest.stream;
}

function stopDemoVoice() {
  if (state.demoTimerId) {
    clearInterval(state.demoTimerId);
    state.demoTimerId = null;
  }
  if (state.demoVoiceNodes) {
    try {
      state.demoVoiceNodes.osc1.stop();
      state.demoVoiceNodes.osc2.stop();
    } catch {
      // уже остановлен
    }
    state.demoVoiceNodes = null;
  }
}

async function startSinging() {
  if (state.isSinging) {
    await stopSinging({ upload: true, reason: 'user_stop' });
    return;
  }
  hideError();
  stopListening();
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'play-and-record';
  } catch {
    // не поддерживается
  }

  // Сбрасываем буферы телеметрии на новый прогон
  state.sessionStartedAtMs = performance.now();
  state.lastFrameLoggedAtMs = 0;
  state.logEvents = [];
  state.logFrames = [];
  state.micSettings = null;
  logEvent('start_clicked');

  try {
    const audioCtx = await ensureAudioContext();
    const stream = IS_DEMO_MODE ? createDemoVoiceStream(audioCtx) : await requestMicStream();
    state.micStream = stream;

    // Снимаем технические настройки дорожки микрофона (без deviceId/groupId)
    const audioTrack = stream.getAudioTracks()[0];
    if (audioTrack) {
      const rawSettings = audioTrack.getSettings ? audioTrack.getSettings() : {};
      state.micSettings = {
        sampleRate: rawSettings.sampleRate ?? null,
        channelCount: rawSettings.channelCount ?? null,
        echoCancellation: rawSettings.echoCancellation ?? null,
        noiseSuppression: rawSettings.noiseSuppression ?? null,
        autoGainControl: rawSettings.autoGainControl ?? null,
        latency: rawSettings.latency ?? null,
      };
      audioTrack.onended = () => logEvent('mic_track_ended');
      audioTrack.onmute = () => logEvent('mic_track_muted');
      audioTrack.onunmute = () => logEvent('mic_track_unmuted');
    }

    const source = audioCtx.createMediaStreamSource(stream);
    let usingWorklet = false;

    if (audioCtx.audioWorklet && window.isSecureContext) {
      try {
        if (!state.workletLoaded) {
          const workletUrl = new URL('./pitch-worklet.js', import.meta.url).href;
          await audioCtx.audioWorklet.addModule(workletUrl);
          state.workletLoaded = true;
        }
        const worklet = new AudioWorkletNode(audioCtx, 'pitch-capture-processor', {
          processorOptions: {
            windowSize: DEFAULT_WINDOW_SIZE,
            hopSize: DEFAULT_HOP_SIZE,
          },
        });
        worklet.port.onmessage = (event) => {
          const frame = event.data?.frame;
          if (frame) {
            capturePcmChunkForWav(frame, !state.pcmFirstFrameCaptured);
            state.pcmFirstFrameCaptured = true;
            processAudioBuffer(frame, performance.now());
          }
        };
        source.connect(worklet);
        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;
        worklet.connect(silentGain);
        silentGain.connect(audioCtx.destination);
        state.workletNode = worklet;
        state.captureMode = 'Worklet';
        usingWorklet = true;
      } catch (workletErr) {
        logEvent('worklet_fallback', workletErr?.message || 'worklet_failed');
        usingWorklet = false;
      }
    }

    if (!usingWorklet) {
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 2048;
      source.connect(analyser);
      state.analyserNode = analyser;
      state.analyserRawBuf = new Float32Array(analyser.fftSize);
      state.analyserBuf = new Float32Array(DEFAULT_WINDOW_SIZE);
      state.captureMode = 'Analyser';
    }

    state.isSinging = true;
    state.playheadSec = 0;
    state.trail = [];
    state.latencySamples = [];
    state.smoother.reset();
    state.lastTickMs = performance.now();

    startAudioRecording(stream, usingWorklet);
    logEvent('mic_started', { captureMode: state.captureMode });
    setUploadBar(
      'recording',
      PROBE_UPLOAD_KEY
        ? '● Пишу лог и звук… Как споёшь — нажми «Остановить»'
        : '● Пишу пробу… Как споёшь — нажми «Остановить»'
    );

    stageHint.classList.add('faded');
    studioDot.classList.add('live');
    btnSing.classList.add('active');
    btnSing.textContent = 'Остановить';
    setStatus('idle', 'Слушаю голос…');
  } catch (err) {
    const errName = err?.name || 'Error';
    const message =
      errName === 'NotAllowedError'
        ? 'Доступ к микрофону запрещён. Разреши микрофон в настройках Telegram/браузера и попробуй снова.'
        : `Не удалось включить микрофон (${errName}): ${err?.message || 'проверь разрешения устройства'}.`;
    logEvent('mic_error', { name: errName, message: err?.message || '' });
    showError('Микрофон не подключился', message);
    await stopSinging({ upload: true, reason: `mic_error:${errName}` });
  }
}

async function stopSinging({ upload = false, reason = 'stop' } = {}) {
  const wasActive = state.isSinging || state.logEvents.length > 0;
  state.isSinging = false;
  state.latestVoice = null;
  stopDemoVoice();

  if (state.workletNode) {
    try {
      state.workletNode.port.onmessage = null;
      state.workletNode.disconnect();
    } catch {
      // ok
    }
    state.workletNode = null;
  }
  if (state.analyserNode) {
    try {
      state.analyserNode.disconnect();
    } catch {
      // ok
    }
    state.analyserNode = null;
  }

  // Сначала финализируем запись и отправляем на Mac, пока не закрыты треки, либо закрываем треки сразу после stopAudioRecordingBlob
  if (upload && wasActive) {
    const uploadPromise = finalizeAndUploadSession(reason);
    // Останавливаем дорожки микрофона чуть после вызова MediaRecorder.stop внутри finalizeAndUploadSession
    setTimeout(() => {
      if (state.micStream) {
        for (const track of state.micStream.getTracks()) track.stop();
        state.micStream = null;
      }
    }, 150);
    await uploadPromise;
  } else if (state.micStream) {
    for (const track of state.micStream.getTracks()) track.stop();
    state.micStream = null;
  }

  studioDot.classList.remove('live');
  btnSing.classList.remove('active');
  btnSing.textContent = IS_DEMO_MODE ? 'Запустить демо-голос' : 'Включить микрофон';
  if (!state.isListening) setStatus('idle', 'Готов');
}

function resetProbe() {
  state.playheadSec = 0;
  state.trail = [];
  state.latestVoice = null;
  state.latencySamples = [];
  state.smoother.reset();
  metricLatency.textContent = '—';
  metricLatency.className = 'metric-value';
  metricCents.textContent = '—';
  if (!state.isSinging && !state.isListening) {
    stageHint.classList.remove('faded');
    setStatus('idle', 'Готов');
  }
}

// Отрисовка сцены в стиле «тёмная уютная студия»
function drawFrame(nowMs) {
  const rect = canvas.getBoundingClientRect();
  const width = rect.width;
  const height = rect.height;

  if (state.isSinging || state.isListening) {
    const dtSec = Math.min(0.1, Math.max(0, (nowMs - state.lastTickMs) / 1000));
    state.lastTickMs = nowMs;
    if (state.isListening && refAudioEl && !refAudioEl.paused && Number.isFinite(refAudioEl.currentTime)) {
      state.playheadSec = refAudioEl.currentTime;
    } else {
      state.playheadSec += dtSec;
    }

    if (state.playheadSec > state.contour.durationSec) {
      if (state.isSinging && toggleLoop.checked) {
        state.playheadSec = 0;
        state.trail = [];
      } else if (state.isSinging) {
        stopSinging({ upload: true, reason: 'contour_finished' });
      }
    }
  }

  if (state.isSinging && state.analyserNode && state.analyserBuf && state.analyserRawBuf) {
    state.analyserNode.getFloatTimeDomainData(state.analyserRawBuf);
    state.analyserBuf.set(
      state.analyserRawBuf.subarray(state.analyserRawBuf.length - DEFAULT_WINDOW_SIZE)
    );
    processAudioBuffer(state.analyserBuf, nowMs);
  }

  ctx.clearRect(0, 0, width, height);

  // 1. Полутоновая сетка
  ctx.lineWidth = 1;
  ctx.strokeStyle = COLORS.grid;
  for (let s = state.contour.minSemitones; s <= state.contour.maxSemitones; s++) {
    const y = Math.round(semitoneToY(s, height)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }

  // 2. Мягкий серый коридор попадания (±25 центов) + серая линия-эталон
  const tStart = Math.max(0, state.playheadSec - WINDOW_HISTORY_SEC - 0.2);
  const tEnd = Math.min(state.contour.durationSec, state.playheadSec + WINDOW_FUTURE_SEC + 0.2);
  const stepSec = 0.05;
  const refPts = [];
  for (let t = tStart; t <= tEnd + 0.001; t += stepSec) {
    const clampedT = Math.min(state.contour.durationSec, t);
    const sample = sampleReferenceContour(state.contour, clampedT);
    if (sample.active) {
      refPts.push({
        x: timeToX(clampedT, width),
        y: semitoneToY(sample.semitones, height),
        yTop: semitoneToY(sample.semitones + TOLERANCE_CENTS / 100, height),
        yBot: semitoneToY(sample.semitones - TOLERANCE_CENTS / 100, height),
      });
    }
  }

  if (refPts.length > 1) {
    ctx.beginPath();
    ctx.moveTo(refPts[0].x, refPts[0].yTop);
    for (let i = 1; i < refPts.length; i++) ctx.lineTo(refPts[i].x, refPts[i].yTop);
    for (let i = refPts.length - 1; i >= 0; i--) ctx.lineTo(refPts[i].x, refPts[i].yBot);
    ctx.closePath();
    ctx.fillStyle = COLORS.refCorridor;
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(refPts[0].x, refPts[0].y);
    for (let i = 1; i < refPts.length; i++) ctx.lineTo(refPts[i].x, refPts[i].y);
    ctx.strokeStyle = COLORS.refLine;
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
  }

  // 3. Вертикальный курсор настоящего времени
  const cursorX = timeToX(state.playheadSec, width);
  const gradCursor = ctx.createLinearGradient(cursorX, 0, cursorX, height);
  gradCursor.addColorStop(0, 'rgba(255,255,255,0)');
  gradCursor.addColorStop(0.5, COLORS.cursor);
  gradCursor.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.strokeStyle = gradCursor;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(cursorX, 12);
  ctx.lineTo(cursorX, height - 12);
  ctx.stroke();

  const refNow = sampleReferenceContour(state.contour, state.playheadSec);
  if (refNow.active) {
    const refY = semitoneToY(refNow.semitones, height);
    ctx.beginPath();
    ctx.arc(cursorX, refY, state.isListening ? 6.5 : 4.5, 0, Math.PI * 2);
    ctx.fillStyle = state.isListening ? '#38BDF8' : 'rgba(226, 232, 240, 0.72)';
    ctx.fill();
  }

  // 4. Живая светящаяся линия голоса поверх серой дорожки
  if (state.trail.length > 1) {
    ctx.lineWidth = 3.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (let i = 1; i < state.trail.length; i++) {
      const a = state.trail[i - 1];
      const b = state.trail[i];
      if (b.t - a.t > 0.18 || b.t < state.playheadSec - WINDOW_HISTORY_SEC - 0.3) continue;
      const x1 = timeToX(a.t, width);
      const y1 = semitoneToY(a.semitones, height);
      const x2 = timeToX(b.t, width);
      const y2 = semitoneToY(b.semitones, height);

      const color = COLORS[b.status] || COLORS.hit;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.shadowColor = color;
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.restore();
    }
  }

  if (state.latestVoice && state.isSinging) {
    const vx = cursorX;
    const vy = semitoneToY(state.latestVoice.semitones, height);
    const vColor = COLORS[state.latestVoice.status] || COLORS.hit;

    ctx.save();
    ctx.fillStyle = vColor;
    ctx.shadowColor = vColor;
    ctx.shadowBlur = 18;
    ctx.beginPath();
    ctx.arc(vx, vy, 6.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    if (state.latestVoice.status === 'low' || state.latestVoice.status === 'high') {
      const arrow = state.latestVoice.status === 'low' ? '↑ выше' : '↓ ниже';
      ctx.save();
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillStyle = vColor;
      ctx.fillText(arrow, vx + 12, vy + 4);
      ctx.restore();
    }
  }

  recordLatencySample(performance.now());
  requestAnimationFrame(drawFrame);
}

// События кнопок
btnSing.addEventListener('click', startSinging);
btnListen.addEventListener('click', startListening);
btnReset.addEventListener('click', resetProbe);
btnRetryMic.addEventListener('click', startSinging);
btnRetryUpload.addEventListener('click', () => {
  if (state.lastUploadPayload) sendProbePayload(state.lastUploadPayload);
});
btnCopyReport.addEventListener('click', async () => {
  if (!state.lastReportText) return;
  try {
    await navigator.clipboard.writeText(state.lastReportText);
    btnCopyReport.textContent = 'Скопировано ✓';
  } catch {
    // Fallback для строгих мобильных WebView
    const ta = document.createElement('textarea');
    ta.value = state.lastReportText;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    btnCopyReport.textContent = 'Скопировано ✓';
  }
  setTimeout(() => (btnCopyReport.textContent = 'Скопировать итог'), 2000);
});
btnDownloadWav.addEventListener('click', () => {
  if (!state.lastWavBlobUrl) return;
  const a = document.createElement('a');
  a.href = state.lastWavBlobUrl;
  a.download = 'intonation-probe.wav';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
});
btnCopyUrl.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(window.location.href);
    btnCopyUrl.textContent = 'Ссылка скопирована ✓';
    setTimeout(() => (btnCopyUrl.textContent = 'Скопировать ссылку для браузера'), 2000);
  } catch {
    btnCopyUrl.textContent = window.location.href;
  }
});

if (refAudioEl) {
  refAudioEl.addEventListener('ended', () => {
    stopListening();
    state.playheadSec = 0;
    setStatus('idle', 'Теперь спой сам');
  });
}

window.addEventListener('resize', resizeCanvas);
initTelegram();
ensureReferenceAudioReady();
resizeCanvas();
requestAnimationFrame(drawFrame);

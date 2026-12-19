/**
 * Чистый модуль определения высоты голоса (YIN + параболическая интерполяция),
 * сглаживания, сравнения с эталонной интонацией, расчёта задержки и защиты от эха.
 * Работает одинаково в браузере (Telegram Mini App) и в Node.js (EDD-экзамены).
 */

export const DEFAULT_WINDOW_SIZE = 1536;
export const DEFAULT_HOP_SIZE = 256;

/**
 * Пробная 10-секундная плавная волна интонации для ИДЕЯ-1:
 * опора -> плавный подъём -> удержание вершины -> мягкий спуск -> возврат.
 * Частоты в Гц (база C4 = 261.63 Гц; при octaveNormalize=true удобно для любого голоса).
 */
export const PROBE_CONTOUR = {
  id: 'probe-wave-1',
  name: 'Плавная волна интонации',
  durationSec: 10.0,
  baseHz: 261.63, // C4
  minSemitones: -4,
  maxSemitones: 11,
  points: [
    { t: 0.0, hz: 261.63 },  // C4 — спокойный старт
    { t: 1.5, hz: 261.63 },  // C4 — ровная опора
    { t: 3.3, hz: 392.00 },  // G4 — плавный подъём на квинту
    { t: 5.5, hz: 392.00 },  // G4 — удержание вершины (проверка на просадку)
    { t: 7.2, hz: 293.66 },  // D4 — мягкий спуск
    { t: 8.6, hz: 261.63 },  // C4 — возврат в тонику
    { t: 10.0, hz: 261.63 }, // C4 — ровное завершение
  ],
};

export function hzToSemitones(hz, baseHz = 261.63) {
  return 12 * Math.log2(hz / baseHz);
}

export function semitonesToHz(semitones, baseHz = 261.63) {
  return baseHz * Math.pow(2, semitones / 12);
}

/**
 * Плавная интерполяция эталонного контура по времени (в полутонах через smoothstep).
 */
export function sampleReferenceContour(contour, timeSec) {
  if (!contour || !Array.isArray(contour.points) || contour.points.length === 0) {
    return { active: false, hz: null, semitones: null };
  }
  if (timeSec < 0 || timeSec > contour.durationSec) {
    return { active: false, hz: null, semitones: null };
  }
  const pts = contour.points;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (timeSec >= a.t && timeSec <= b.t) {
      const span = b.t - a.t;
      const u = span > 0 ? (timeSec - a.t) / span : 0;
      // Косинусная плавность (smoothstep) — без резких углов
      const s = 0.5 - 0.5 * Math.cos(Math.PI * u);
      const semiA = hzToSemitones(a.hz, contour.baseHz);
      const semiB = hzToSemitones(b.hz, contour.baseHz);
      const semitones = semiA + (semiB - semiA) * s;
      return {
        active: true,
        hz: semitonesToHz(semitones, contour.baseHz),
        semitones,
      };
    }
  }
  const last = pts[pts.length - 1];
  return {
    active: true,
    hz: last.hz,
    semitones: hzToSemitones(last.hz, contour.baseHz),
  };
}

/**
 * Алгоритм YIN (de Cheveigné & Kawahara) для точного определения высоты голоса.
 * Устойчив к богатым гармоникам (не скачет на октаву) и отсекает тишину / белый шум.
 */
export function detectPitchYIN(buffer, sampleRate = 48000, options = {}) {
  const {
    minFreq = 65,      // C2 (глубокий бас)
    maxFreq = 1050,    // C6 (высокое сопрано)
    rmsThreshold = 0.0035, // ловит спокойный голос на iPhone без AGC (пол комнаты ~0.0003)
    yinThreshold = 0.14,
  } = options;

  const n = buffer.length;
  if (n < 256) {
    return { voiced: false, hz: null, confidence: 0, rms: 0 };
  }

  // 1. Проверка уровня сигнала (RMS) и удаление DC-смещения
  let sum = 0;
  for (let i = 0; i < n; i++) sum += buffer[i];
  const mean = sum / n;

  let energy = 0;
  for (let i = 0; i < n; i++) {
    const v = buffer[i] - mean;
    energy += v * v;
  }
  const rms = Math.sqrt(energy / n);
  if (rms < rmsThreshold) {
    return { voiced: false, hz: null, confidence: 0, rms };
  }

  const minTau = Math.max(2, Math.floor(sampleRate / maxFreq));
  const maxTau = Math.min(Math.floor(sampleRate / minFreq), Math.floor(n / 2));
  const integrationLen = n - maxTau;
  if (maxTau <= minTau || integrationLen < 64) {
    return { voiced: false, hz: null, confidence: 0, rms };
  }

  // 2. Разностная функция d(tau) и кумулятивная нормализованная разность CMNDF d'(tau)
  const cmndf = new Float32Array(maxTau + 1);
  cmndf[0] = 1;

  let runningSum = 0;
  for (let tau = 1; tau <= maxTau; tau++) {
    let diff = 0;
    for (let j = 0; j < integrationLen; j++) {
      const delta = buffer[j] - buffer[j + tau];
      diff += delta * delta;
    }
    runningSum += diff;
    cmndf[tau] = runningSum > 0 ? (diff * tau) / runningSum : 1;
  }

  // 3. Поиск ПЕРВОГО локального минимума ниже порога yinThreshold (защита от субгармоник/октав)
  let bestTau = -1;
  for (let tau = minTau; tau < maxTau; tau++) {
    if (cmndf[tau] < yinThreshold) {
      while (tau + 1 < maxTau && cmndf[tau + 1] < cmndf[tau]) {
        tau++;
      }
      bestTau = tau;
      break;
    }
  }

  if (bestTau === -1) {
    return { voiced: false, hz: null, confidence: 0, rms };
  }

  // 4. Параболическая интерполяция для суб-сэмпловой точности (~1-2 цента)
  let refinedTau = bestTau;
  if (bestTau > minTau && bestTau < maxTau) {
    const y0 = cmndf[bestTau - 1];
    const y1 = cmndf[bestTau];
    const y2 = cmndf[bestTau + 1];
    const denom = 2 * (2 * y1 - y2 - y0);
    if (Math.abs(denom) > 1e-9) {
      const shift = (y2 - y0) / denom;
      if (Math.abs(shift) <= 1) {
        refinedTau = bestTau + shift;
      }
    }
  }

  const hz = sampleRate / refinedTau;
  if (!Number.isFinite(hz) || hz < minFreq || hz > maxFreq) {
    return { voiced: false, hz: null, confidence: 0, rms };
  }

  const confidence = Math.max(0, Math.min(1, 1 - cmndf[bestTau]));
  return { voiced: true, hz, confidence, rms };
}

/**
 * Адаптивное сглаживание контура высоты без заметного лага на подъездах (glissando):
 * - на ровной ноте (< 18 центов) мягко убирает микро-дрожь;
 * - на плавном движении голоса (подъезд / интонация) реагирует почти мгновенно;
 * - одиночный невозможный скачок (> 5 полутонов за 1 кадр) требует подтверждения 2-м кадром.
 */
export class PitchSmoother {
  constructor({
    steadyAlpha = 0.45,
    moveAlpha = 0.92,
    maxGapFrames = 4,
    octaveConfirmFrames = 5,
    bigJumpConfirmFrames = 3,
  } = {}) {
    this.steadyAlpha = steadyAlpha;
    this.moveAlpha = moveAlpha;
    this.maxGapFrames = maxGapFrames;
    this.octaveConfirmFrames = octaveConfirmFrames;
    this.bigJumpConfirmFrames = bigJumpConfirmFrames;
    this.emaLog = null;
    this.pendingJumpLog = null;
    this.pendingCount = 0;
    this.gapFrames = 0;
  }

  reset() {
    this.emaLog = null;
    this.pendingJumpLog = null;
    this.pendingCount = 0;
    this.gapFrames = 0;
  }

  push(rawResult) {
    if (!rawResult || !rawResult.voiced || !rawResult.hz) {
      this.gapFrames++;
      if (this.gapFrames > this.maxGapFrames) {
        this.reset();
      }
      return { voiced: false, hz: null, confidence: 0, rms: rawResult?.rms ?? 0 };
    }

    this.gapFrames = 0;
    const logVal = Math.log2(rawResult.hz);

    if (this.emaLog === null) {
      this.emaLog = logVal;
      this.pendingJumpLog = null;
      this.pendingCount = 0;
    } else {
      const jumpSemitones = Math.abs(logVal - this.emaLog) * 12;

      if (jumpSemitones > 5) {
        // Резкий скачок: требуем подтверждения серией кадров (отсекает 1-4-кадровые октавные срывы)
        const isOctaveLike = Math.abs(jumpSemitones - 12) < 1.8;
        const needed = isOctaveLike ? this.octaveConfirmFrames : this.bigJumpConfirmFrames;
        if (
          this.pendingJumpLog !== null &&
          Math.abs(logVal - this.pendingJumpLog) * 12 < 1.8
        ) {
          this.pendingCount++;
          this.pendingJumpLog = 0.5 * this.pendingJumpLog + 0.5 * logVal;
          if (this.pendingCount >= needed) {
            this.emaLog = this.pendingJumpLog;
            this.pendingJumpLog = null;
            this.pendingCount = 0;
          }
        } else {
          this.pendingJumpLog = logVal;
          this.pendingCount = 1;
        }
      } else {
        this.pendingJumpLog = null;
        this.pendingCount = 0;
        // Плавный переход от steadyAlpha (ровная нота) к moveAlpha (glissando / интонация)
        const t = Math.min(1, Math.max(0, (jumpSemitones - 0.15) / 0.25));
        const alpha = this.steadyAlpha + (this.moveAlpha - this.steadyAlpha) * t;
        this.emaLog = this.emaLog + alpha * (logVal - this.emaLog);
      }
    }

    return {
      voiced: true,
      hz: Math.pow(2, this.emaLog),
      confidence: rawResult.confidence,
      rms: rawResult.rms,
    };
  }
}

/**
 * Сравнение живого голоса с эталонной линией в центах.
 * При octaveNormalize=true автоматически переносит голос в октаву эталона,
 * чтобы оценивать чистоту интонации для любого тембра.
 */
export function compareToTarget(
  voiceHz,
  targetHz,
  { toleranceCents = 25, octaveNormalize = true } = {}
) {
  if (!voiceHz || !targetHz || voiceHz <= 0 || targetHz <= 0) {
    return { status: 'silent', centsDiff: 0, normalizedVoiceHz: null };
  }

  const rawCents = 1200 * Math.log2(voiceHz / targetHz);
  let centsDiff = rawCents;
  let octaveShift = 0;

  if (octaveNormalize) {
    octaveShift = Math.round(rawCents / 1200);
    centsDiff = rawCents - 1200 * octaveShift;
  }

  const normalizedVoiceHz = voiceHz / Math.pow(2, octaveShift);
  let status = 'hit';
  if (centsDiff < -toleranceCents) status = 'low';
  else if (centsDiff > toleranceCents) status = 'high';

  return {
    status,
    centsDiff,
    octaveShift,
    normalizedVoiceHz,
  };
}

/**
 * Консервативный расчёт полной задержки (аудиобуфер + окно анализа + отрисовка кадра).
 * Порог ИДЕЯ-1: <= 80 мс.
 */
export function computeTotalLatencyMs({
  baseLatencySec = 0.01,
  windowSize = DEFAULT_WINDOW_SIZE,
  sampleRate = 48000,
  renderDeltaMs = 0,
  thresholdMs = 80,
}) {
  const safeBaseMs =
    Number.isFinite(baseLatencySec) && baseLatencySec > 0 ? baseLatencySec * 1000 : 10;
  const windowMs = (windowSize / sampleRate) * 1000;
  const safeRenderMs = Number.isFinite(renderDeltaMs) && renderDeltaMs >= 0 ? renderDeltaMs : 0;
  const totalMs = safeBaseMs + windowMs + safeRenderMs;
  return {
    baseMs: safeBaseMs,
    windowMs,
    renderMs: safeRenderMs,
    totalMs,
    pass: totalMs <= thresholdMs,
  };
}

/**
 * Защита от эха динамика (REG-1): во время проигрывания эталона и cooldownMs после окончания
 * микрофон не оценивается, чтобы динамик телефона не давал ложного «зелёного попадания».
 */
export function createEchoGuard(cooldownMs = 400) {
  let playing = false;
  let endedAtMs = -Infinity;

  return {
    markPlaybackStart() {
      playing = true;
    },
    markPlaybackEnd(nowMs) {
      playing = false;
      endedAtMs = nowMs;
    },
    isBlocked(nowMs) {
      if (playing) return true;
      return nowMs - endedAtMs < cooldownMs;
    },
  };
}

/**
 * Подсчёт 95-го перцентиля для честной диагностики задержки на экране.
 */
export function percentile95(values) {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)));
  return sorted[idx];
}

/**
 * Честная сводка по всем кадрам живой пробы (для автосохранения в report.json).
 */
export function summarizeProbeFrames(frames) {
  const counts = { hit: 0, low: 0, high: 0, silent: 0 };
  const latencies = [];
  let voicedFrames = 0;
  let octaveJumps = 0;
  let prevVoiced = null;

  for (const f of frames || []) {
    const st = f.status && counts[f.status] !== undefined ? f.status : f.voiced ? 'hit' : 'silent';
    counts[st]++;

    if (Number.isFinite(f.totalLatencyMs) && f.totalLatencyMs >= 0) {
      latencies.push(f.totalLatencyMs);
    }

    if (f.voiced && Number.isFinite(f.smoothedHz) && f.smoothedHz > 0) {
      voicedFrames++;
      if (prevVoiced && f.tMs - prevVoiced.tMs <= 250) {
        const jumpCents = Math.abs(1200 * Math.log2(f.smoothedHz / prevVoiced.smoothedHz));
        if (jumpCents > 500) octaveJumps++;
      }
      prevVoiced = f;
    } else {
      prevVoiced = null;
    }
  }

  const sortedLat = [...latencies].sort((a, b) => a - b);
  const p50 = sortedLat.length ? sortedLat[Math.floor(0.5 * (sortedLat.length - 1))] : 0;
  const p95 = percentile95(sortedLat);
  const maxLat = sortedLat.length ? sortedLat[sortedLat.length - 1] : 0;
  const durationMs =
    frames && frames.length >= 2 ? Math.max(0, frames[frames.length - 1].tMs - frames[0].tMs) : 0;

  return {
    totalFrames: frames ? frames.length : 0,
    voicedFrames,
    durationSec: Number((durationMs / 1000).toFixed(2)),
    counts,
    octaveJumps,
    latencyP50Ms: Number(p50.toFixed(1)),
    latencyP95Ms: Number(p95.toFixed(1)),
    latencyMaxMs: Number(maxLat.toFixed(1)),
    passLatency80ms: sortedLat.length > 0 && p95 <= 80,
  };
}

/**
 * Кодирует массив 16-bit моно PCM-чанков в стандартный RIFF/WAVE (audio/wav).
 * Работает одинаково на iOS Telegram, Android и Mac без зависимости от MediaRecorder.
 */
export function encodeWavBytes(int16Chunks, sampleRate = 24000) {
  let totalSamples = 0;
  for (const ch of int16Chunks || []) totalSamples += ch.length;
  const dataSize = totalSamples * 2;
  const bytes = new Uint8Array(44 + dataSize);
  const view = new DataView(bytes.buffer);

  const writeAscii = (offset, str) => {
    for (let i = 0; i < str.length; i++) bytes[offset + i] = str.charCodeAt(i);
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byteRate
  view.setUint16(32, 2, true); // blockAlign
  view.setUint16(34, 16, true); // bitsPerSample
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (const ch of int16Chunks || []) {
    for (let i = 0; i < ch.length; i++) {
      view.setInt16(offset, ch[i], true);
      offset += 2;
    }
  }
  return bytes;
}

/**
 * Синтезирует мягкий студийный WAV-файл эталонной волны для <audio playsinline>.
 * В отличие от Web Audio OscillatorNode, HTML <audio> играет на iPhone даже с
 * включённым боковым переключателем «Без звука» (Silent Mode).
 */
export function synthesizeReferenceWavBytes(contour, sampleRate = 24000) {
  const totalSamples = Math.max(1, Math.round((contour?.durationSec || 1) * sampleRate));
  const pcm = new Int16Array(totalSamples);
  const fadeInSamples = Math.min(totalSamples / 4, Math.round(0.18 * sampleRate));
  const fadeOutSamples = Math.min(totalSamples / 4, Math.round(0.22 * sampleRate));
  const gain = 0.42;

  let phase = 0;
  let lastHz = contour?.baseHz || 261.63;
  // Сэмплируем контур каждые 64 сэмпла (~2.6 мс) — гладко и мгновенно (<5 мс на 10 сек)
  const blockSize = 64;
  for (let start = 0; start < totalSamples; start += blockSize) {
    const tSec = start / sampleRate;
    const sample = sampleReferenceContour(contour, tSec);
    const hz = sample.active && sample.hz ? sample.hz : lastHz;
    lastHz = hz;
    const phaseInc = (2 * Math.PI * hz) / sampleRate;
    const end = Math.min(totalSamples, start + blockSize);

    for (let i = start; i < end; i++) {
      let env = 1;
      if (i < fadeInSamples) env = i / fadeInSamples;
      else if (i > totalSamples - fadeOutSamples) env = (totalSamples - i) / fadeOutSamples;

      // Тёплый тембр без резких верхних призвуков
      const wave =
        0.78 * Math.sin(phase) +
        0.16 * Math.sin(2 * phase) +
        0.06 * Math.sin(3 * phase);
      const val = Math.max(-1, Math.min(1, wave * gain * env));
      pcm[i] = val < 0 ? Math.round(val * 32768) : Math.round(val * 32767);
      phase += phaseInc;
      if (phase > 2 * Math.PI) phase -= 2 * Math.PI;
    }
  }

  return encodeWavBytes([pcm], sampleRate);
}

/**
 * Компактная человекочитаемая сводка пробы для копирования в чат со статического GitHub Pages.
 */
export function formatProbeReportText(report) {
  const env = report?.env || {};
  const settings = report?.settings || {};
  const s = report?.summary || {};
  const events = Array.isArray(report?.events) ? report.events : [];

  const envLabel = env.inTelegram
    ? `TG (${env.tgPlatform || 'unknown'})`
    : env.isDemoMode
      ? 'Демо-поток'
      : 'Браузер';
  const sr = settings.audioContext?.sampleRate ? `${Math.round(settings.audioContext.sampleRate / 1000)}кГц` : '—';
  const mode = settings.captureMode || '—';
  const p95 = Number.isFinite(s.latencyP95Ms) ? `${s.latencyP95Ms} мс ${s.passLatency80ms ? '✓' : '!'}` : '—';
  const voicedPct =
    s.totalFrames > 0 ? Math.round((100 * (s.voicedFrames || 0)) / s.totalFrames) : 0;
  const counts = s.counts || { hit: 0, low: 0, high: 0, silent: 0 };

  const errorEvents = events.filter(
    (e) =>
      e.type === 'mic_error' ||
      e.type === 'mic_track_ended' ||
      e.type === 'worklet_fallback' ||
      e.type === 'ref_audio_play_rejected' ||
      e.type === 'ref_audio_fallback_error'
  );
  const errStr =
    errorEvents.length === 0
      ? 'ошибок: нет'
      : `ошибки: ${errorEvents
          .map((e) => `${e.type}${e.detail ? `(${typeof e.detail === 'string' ? e.detail : e.detail.name || JSON.stringify(e.detail)})` : ''}`)
          .join(', ')}`;

  return [
    `Проба ИДЕЯ-1 · ${envLabel}`,
    `Захват: ${mode} (${sr}) · Задержка p95: ${p95}`,
    `Длительность: ${s.durationSec ?? 0}с · Голос: ${voicedPct}% (${s.voicedFrames ?? 0}/${s.totalFrames ?? 0})`,
    `Попадания: в точку ${counts.hit}, ниже ${counts.low}, выше ${counts.high} · срывы >500ц: ${s.octaveJumps ?? 0}`,
    `События: ${errStr}`,
  ].join('\n');
}

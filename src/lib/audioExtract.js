// Pulls the audio track out of a video or audio file in the browser and turns it into small
// mono 16 kHz MP3 parts. Speech recognition only needs this, and short parts transcribe far
// more reliably than one long file: OpenAI's models drift, stop early or cut their output short
// on long audio. Each cut is placed in the quietest moment near the target length, so no word
// is ever split between two parts.

const TARGET_RATE = 16000;
const PART_SECONDS = 300;   // aim for 5-minute parts
const SEARCH_SECONDS = 40;  // look this far back from each target for a quiet moment
const WINDOW = 0.25;        // loudness measured over quarter-second windows

export async function extractSpeechParts(file, onProgress = () => {}) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx || !window.OfflineAudioContext || !window.Worker) {
    throw new Error("This browser cannot extract audio. Please use a recent version of Chrome, Edge or Safari.");
  }

  onProgress({ stage: "reading", progress: 0 });
  const buffer = await file.arrayBuffer();

  onProgress({ stage: "decoding", progress: 0 });
  const ctx = new AudioCtx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(buffer);
  } catch {
    throw new Error("Could not read the audio in this file. Try exporting it as MP4 (H.264/AAC) or MP3.");
  } finally {
    ctx.close?.();
  }

  if (!decoded || decoded.duration < 0.2) {
    throw new Error("This file has no audible audio track.");
  }

  // Resample and mix down to mono 16 kHz.
  const length = Math.ceil(decoded.duration * TARGET_RATE);
  const offline = new OfflineAudioContext(1, length, TARGET_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const rendered = await offline.startRendering();
  const pcm = rendered.getChannelData(0);

  let peak = 0;
  for (let i = 0; i < pcm.length; i += 1) { const v = Math.abs(pcm[i]); if (v > peak) peak = v; }
  const gain = peak > 0 ? Math.min(8, 0.89 / peak) : 1;

  const cuts = findCuts(pcm);
  const bounds = [0, ...cuts, pcm.length];
  const baseName = (file.name || "audio").replace(/\.[^/.]+$/, "");
  const parts = [];
  for (let i = 0; i < bounds.length - 1; i += 1) {
    const slice = pcm.slice(bounds[i], bounds[i + 1]);
    const blob = await encode(slice, gain, (progress) => {
      onProgress({ stage: "encoding", progress: Math.round(((i + progress / 100) / (bounds.length - 1)) * 100) });
    });
    parts.push({
      file: new File([blob], bounds.length > 2 ? `${baseName}-part${i + 1}.mp3` : `${baseName}.mp3`, { type: "audio/mpeg" }),
      offset: bounds[i] / TARGET_RATE,
      duration: (bounds[i + 1] - bounds[i]) / TARGET_RATE,
    });
  }
  return { parts, duration: decoded.duration };
}

// Sample positions to cut at: one near every PART_SECONDS, at the quietest window before it.
function findCuts(pcm) {
  const total = pcm.length / TARGET_RATE;
  if (total <= PART_SECONDS + 60) return [];
  const win = Math.round(WINDOW * TARGET_RATE);
  const cuts = [];
  let last = 0;
  for (let target = PART_SECONDS; total - target > 60; target = last / TARGET_RATE + PART_SECONDS) {
    const from = Math.max(last / TARGET_RATE + 60, target - SEARCH_SECONDS);
    let best = Math.round(target * TARGET_RATE);
    let bestEnergy = Infinity;
    for (let t = from; t <= target; t += WINDOW / 2) {
      const start = Math.round(t * TARGET_RATE);
      let sum = 0;
      for (let i = start; i < start + win && i < pcm.length; i += 4) sum += pcm[i] * pcm[i];
      if (sum < bestEnergy) { bestEnergy = sum; best = start + Math.round(win / 2); }
    }
    cuts.push(best);
    last = best;
  }
  return cuts;
}

function encode(pcm, gain, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../workers/mp3Encoder.worker.js", import.meta.url), { type: "module" });
    worker.onmessage = (event) => {
      const msg = event.data;
      if (msg.type === "progress") onProgress(msg.progress);
      if (msg.type === "done") { worker.terminate(); resolve(msg.blob); }
      if (msg.type === "error") { worker.terminate(); reject(new Error(msg.message)); }
    };
    worker.onerror = () => { worker.terminate(); reject(new Error("Audio encoding failed.")); };
    worker.postMessage({ pcm, gain }, [pcm.buffer]);
  });
}

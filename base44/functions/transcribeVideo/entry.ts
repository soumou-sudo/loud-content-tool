import { createClientFromRequest } from 'npm:@base44/sdk@0.8.61';
import OpenAI from 'npm:openai@4.57.0';
import { toFile } from 'npm:openai@4.57.0/uploads';
import { secrets } from 'base44:runtime';

const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024;
const PAUSE_SPLIT_THRESHOLD = 1.2;
const STRONG_PAUSE_SPLIT_THRESHOLD = 0.6;
const MAX_SEGMENT_DURATION = 6;
const MAX_SEGMENT_CHARS = 90;
const MIN_SEGMENT_CHARS = 18;
const MIN_SEGMENT_WORDS = 3;
const FALLBACK_WORDS_PER_CUE = 8;
const DAILY_TRANSCRIPTION_LIMIT = 30;
// No prompt is ever sent: any prompt biases Whisper toward one language and it
// silently skips speech in the other (tested on mixed English/Arabic audio).


// LOUD team only: transcription runs on LOUD's OpenAI key, so accounts outside
// these email domains are refused even when signed in.
const ALLOWED_DOMAINS = ['loud.ae'];
const isAllowed = (user) => ALLOWED_DOMAINS.some((d) => String(user?.email || '').toLowerCase().endsWith(`@${d}`));

export default async function(req) {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();

    if (!user) {
      return Response.json({ error: 'Please sign in before starting transcription.' }, { status: 401 });
    }
    if (!isAllowed(user)) {
      return Response.json({ error: 'This tool is only available to the LOUD team.' }, { status: 403 });
    }

    const contentType = req.headers.get('content-type') || '';
    let mediaFile = null;
    let filename = 'media';
    let mimeType = 'audio/mpeg';
    let wordsPerSegment = 0;
    let requestedLanguage = '';
    let partIndex = 0;

    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      const file = formData.get('video') || formData.get('audio') || formData.get('file');
      if (file && typeof file !== 'string') {
        mediaFile = file;
        filename = file.name || filename;
        mimeType = file.type || mimeType;
      }
    } else {
      const body = await req.json();
      const fileUrl = body?.file_url;
      requestedLanguage = normalizeRequestedLanguage(body?.transcription_language);
      // Long recordings arrive as several ~5-minute parts; the daily allowance counts the recording once.
      partIndex = Math.max(0, Math.min(500, Math.floor(Number(body?.part_index) || 0)));
      filename = body?.filename || filename;
      mimeType = body?.mime_type || mimeType;
      const requestedWords = Number(body?.words_per_segment);
      wordsPerSegment = Number.isFinite(requestedWords) && requestedWords >= 1 ? Math.floor(requestedWords) : 0;

      if (fileUrl) {
        const fetched = await fetchPublicMedia(fileUrl);
        if (!fetched.ok) {
          return Response.json({ error: 'Could not read the uploaded file.' }, { status: 400 });
        }

        const contentLength = Number(fetched.headers.get('content-length') || 0);
        if (contentLength > MAX_FILE_SIZE_BYTES) {
          return Response.json({ error: 'File is too large. Please upload a file under 25MB.' }, { status: 400 });
        }

        // Read with a hard cap: a missing or false content-length header must
        // not let a huge download exhaust the function's memory.
        const blob = await readCapped(fetched, MAX_FILE_SIZE_BYTES);
        if (!blob) {
          return Response.json({ error: 'File is too large. Please upload a file under 25MB.' }, { status: 400 });
        }
        const detectedType = mimeType || blob.type || 'application/octet-stream';
        mediaFile = new File([blob], filename, { type: detectedType });
      }
    }

    if (!mediaFile) {
      return Response.json({ error: 'No media file was provided.' }, { status: 400 });
    }

    if (mediaFile.size > MAX_FILE_SIZE_BYTES) {
      return Response.json({ error: 'File is too large. Please upload a file under 25MB.' }, { status: 400 });
    }

    // Per-user allowance: the paid transcription providers run on the app
    // owner's keys, so each user gets a fixed number of runs per 24 hours.
    // The run is recorded first and counted second, so parallel requests
    // cannot slip past the limit together. Users cannot edit these records.
    const usage = base44.asServiceRole.entities.TranscriptionUsage;
    if (partIndex === 0) {
      const usageRecord = await usage.create({ user_id: user.id });
      const usedToday = await usage.count({
        user_id: user.id,
        created_date: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() },
      });
      if (usedToday > DAILY_TRANSCRIPTION_LIMIT) {
        await usage.delete(usageRecord.id);
        return Response.json({
          error: `You have reached the limit of ${DAILY_TRANSCRIPTION_LIMIT} transcriptions per 24 hours. Please try again later.`,
        }, { status: 429 });
      }
    }

    const safeName = mediaFile.name || filename;

    const openai = new OpenAI({ apiKey: secrets.get('OPENAI_API_KEY') });

    // 1. ElevenLabs Scribe, when its key is set: the most accurate engine for Arabic dialects
    //    and code-switched speech, and it returns its own word timings.
    const scribe = await transcribeWithScribe(mediaFile, safeName, requestedLanguage);
    if (scribe && scribe.words.length) {
      return respond(scribe.words, scribe.text, scribe.duration, scribe.language, 'scribe', wordsPerSegment);
    }

    // 2. OpenAI, three passes on the same audio in parallel:
    //    - gpt-4o-transcribe-diarize: accurate text with real start/end times per utterance.
    //    - gpt-4o-transcribe: accurate text only (used if the diarize model is unavailable).
    //    - whisper-1: exact word timings, but it often mishears or invents text on Arabic
    //      ("اشتركوا في القناة"), so its words are only trusted when they agree with the others.
    // No `prompt` is sent: Whisper treats the prompt as preceding transcript text.
    const lang = requestedLanguage ? { language: requestedLanguage } : {};
    const [whisperResult, diarizeResult, textResult] = await Promise.allSettled([
      openai.audio.transcriptions.create({
        file: await toFile(mediaFile, safeName), model: 'whisper-1', temperature: 0,
        response_format: 'verbose_json', timestamp_granularities: ['word', 'segment'], ...lang,
      }),
      transcribeDiarized(mediaFile, safeName, requestedLanguage),
      openai.audio.transcriptions.create({
        file: await toFile(mediaFile, safeName), model: 'gpt-4o-transcribe', response_format: 'text', ...lang,
      }),
    ]);

    const whisper = whisperResult.status === 'fulfilled' ? whisperResult.value : null;
    const diarized = diarizeResult.status === 'fulfilled' ? diarizeResult.value : null;
    if (whisperResult.status === 'rejected') console.error('Whisper failed:', whisperResult.reason?.message || whisperResult.reason);
    if (diarizeResult.status === 'rejected') console.error('Diarized transcription failed:', diarizeResult.reason?.message || diarizeResult.reason);
    if (textResult.status === 'rejected') console.error('Reference transcription failed:', textResult.reason?.message || textResult.reason);
    const plainText = textResult.status === 'fulfilled'
      ? String(typeof textResult.value === 'string' ? textResult.value : textResult.value?.text || '').trim() : '';
    const referenceText = plainText || diarized?.text || '';
    if (!whisper && !diarized && !referenceText) throw whisperResult.reason || new Error('Transcription failed.');

    const duration = Number(whisper?.duration) || Number(diarized?.duration) || 0;
    const allSegments = (whisper?.segments || []).filter((seg) => !isHallucination(seg.text));
    const rawSegments = dropHallucinatedSegments(allSegments);
    const whisperWords = buildTimedWords(whisper?.words || [], whisper?.segments || [], rawSegments);

    // Trust Whisper's words only when they cover most of what the accurate models heard.
    const refCount = countWords(referenceText);
    const whisperOk = whisperWords.length >= 3 && (refCount < 5 || whisperWords.length >= refCount * 0.6);
    let words = whisperWords;
    let engine = 'whisper';
    if (!whisperOk) {
      if (diarized?.segments?.length) {
        words = wordsFromSegments(diarized.segments);
        engine = 'diarize';
      } else if (referenceText) {
        const speech = rawSegments.length
          ? { start: Number(rawSegments[0].start) || 0, end: Number(rawSegments[rawSegments.length - 1].end) || duration }
          : { start: 0, end: duration || refCount * 0.45 };
        words = wordsFromSegments([{ start: speech.start, end: Math.max(speech.end, speech.start + 1), text: referenceText }]);
        engine = 'reference';
      }
    }
    return respond(words, referenceText, duration, whisper?.language || requestedLanguage || 'unknown', engine, wordsPerSegment);
  } catch (error) {
    console.error('Transcription error:', error);

    if (error?.status === 401) {
      return Response.json({ error: 'Please sign in before starting transcription.' }, { status: 401 });
    }

    if (error?.code === 'file_not_supported') {
      return Response.json({ error: 'File format not supported. Please use MP4, MOV, MKV, MP3, WAV, M4A, or OGG.' }, { status: 400 });
    }

    if (error?.code === 'file_too_large') {
      return Response.json({ error: 'File is too large. Please upload a file under 25MB.' }, { status: 400 });
    }

    if (error?.message === 'Invalid uploaded file URL.') {
      return Response.json({ error: 'Invalid uploaded file URL.' }, { status: 400 });
    }

    return Response.json({ error: 'Transcription failed. Please try again.' }, { status: 500 });
  }
}

function respond(timedWords, referenceText, duration, language, engine, wordsPerSegment) {
  const words = timedWords
    .filter((w) => !/(\S)\1{7,}/u.test(w.text))
    .map((w) => ({ ...w, language: w.language || inferLanguageFromText(w.text) }));
  let segments = [];
  if (words.length) {
    const cues = wordsPerSegment > 0 ? chunkWordsByCount(words, wordsPerSegment) : buildPauseAwareCues(words);
    segments = dropRepeatedSegments(cues.map(wordsToCue).map((cue, i, arr) => extendCue(cue, arr[i + 1])));
  }
  const finalSegments = segments.length ? segments : buildFallbackSegments(isHallucination(referenceText) ? '' : referenceText, duration);
  return Response.json({
    success: true,
    subtitles: toSrt(finalSegments),
    duration: duration || 0,
    language: language || 'unknown',
    words: words.map(({ text, start, end }) => ({ text, start, end })),
    reference_text: referenceText,
    engine,
  });
}


// Lines Whisper invents on silence or music, mostly learned from YouTube captions.
const HALLUCINATION_PATTERNS = [
  /اشتركوا?\s*(في|ب)?\s*(ال)?قنا[ةه]/, /لا\s*تنس(وا)?\s*(ال)?اشتراك/, /ترجمة\s+نانسي/, /شكرا\s*(لكم\s*)?(على|ل)\s*(ال)?مشاهد[ةه]/,
  /subscribe to (the|my|our) channel/i, /thanks? (you )?for watching/i, /^\W*(you|bye)\W*$/i, /amara\.org/i,
];
function isHallucination(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  // A letter repeated many times ("شوووووو…", "ؤؤؤؤؤ…") is a decoding loop, not speech.
  if (/(\S)\1{7,}/u.test(t)) return true;
  return HALLUCINATION_PATTERNS.some((re) => re.test(t)) && countWords(t) <= 8;
}

// Turns timed utterances into timed words: each word gets a share of its utterance's time in
// proportion to its length. Accurate to well under a second, which is what subtitles need.
function wordsFromSegments(segments) {
  const out = [];
  for (const seg of segments) {
    const tokens = String(seg.text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
    const start = Number(seg.start) || 0;
    const end = Math.max(Number(seg.end) || 0, start + 0.3 * tokens.length);
    if (!tokens.length) continue;
    const weights = tokens.map((t) => [...t].length + 1);
    const total = weights.reduce((a, b) => a + b, 0);
    let t = start;
    tokens.forEach((text, i) => {
      const span = ((end - start) * weights[i]) / total;
      out.push({ text, start: t, end: t + span * 0.92 });
      t += span;
    });
  }
  return out;
}

// gpt-4o-transcribe-diarize returns accurate text with start/end times per utterance.
// Called directly so it doesn't depend on the SDK version knowing the new response format.
async function transcribeDiarized(mediaFile, filename, languageCode) {
  const form = new FormData();
  form.append('file', mediaFile, filename);
  form.append('model', 'gpt-4o-transcribe-diarize');
  form.append('response_format', 'diarized_json');
  form.append('chunking_strategy', 'auto');
  if (languageCode) form.append('language', languageCode);
  const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${secrets.get('OPENAI_API_KEY')}` },
    body: form,
    signal: AbortSignal.timeout(240000),
  });
  if (!res.ok) throw new Error(`diarize ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const segments = (data.segments || [])
    .map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text || '').trim() }))
    .filter((s) => s.text && s.end > s.start);
  return { text: String(data.text || segments.map((s) => s.text).join(' ')).trim(), segments, duration: Number(data.duration) || 0 };
}

// ElevenLabs Scribe, used only when an ELEVENLABS_API_KEY secret is set in Base44.
async function transcribeWithScribe(mediaFile, filename, languageCode) {
  const apiKey = secrets.get('ELEVENLABS_API_KEY');
  if (!apiKey) return null;
  try {
    const form = new FormData();
    form.append('file', mediaFile, filename);
    form.append('model_id', 'scribe_v1');
    form.append('timestamps_granularity', 'word');
    form.append('tag_audio_events', 'false');
    if (languageCode) form.append('language_code', languageCode);
    const res = await fetch('https://api.elevenlabs.io/v1/speech-to-text', {
      method: 'POST', headers: { 'xi-api-key': apiKey }, body: form, signal: AbortSignal.timeout(240000),
    });
    if (!res.ok) { console.error('Scribe failed with status', res.status); return null; }
    const data = await res.json();
    const words = (data.words || [])
      .filter((w) => w.type === 'word' && String(w.text || '').trim())
      .map((w) => ({ text: String(w.text).trim(), start: Number(w.start) || 0, end: Number(w.end) || 0 }));
    const duration = words.length ? words[words.length - 1].end : 0;
    return { words, text: String(data.text || '').trim(), duration, language: data.language_code || languageCode || 'unknown' };
  } catch (error) {
    console.error('Scribe error:', error?.message || error);
    return null;
  }
}

async function fetchPublicMedia(inputUrl) {
  let currentUrl = new URL(String(inputUrl));

  for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
    await assertPublicHttpsUrl(currentUrl);
    const response = await fetch(currentUrl, { redirect: 'manual' });

    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    if (redirectCount === 3) throw new Error('Invalid uploaded file URL.');

    const location = response.headers.get('location');
    if (!location) throw new Error('Invalid uploaded file URL.');
    currentUrl = new URL(location, currentUrl);
  }

  throw new Error('Invalid uploaded file URL.');
}

async function assertPublicHttpsUrl(url) {
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Invalid uploaded file URL.');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new Error('Invalid uploaded file URL.');
  }

  // Uploads only ever live on the platform's own file storage. Accepting no
  // other host (on every redirect hop too) means the address checks below
  // cannot be bypassed with a DNS name the caller controls.
  const isPlatformStorage = hostname === 'base44.app' || hostname.endsWith('.base44.app') ||
    hostname === 'media.base44.com';
  if (!isPlatformStorage) throw new Error('Invalid uploaded file URL.');

  if (isBlockedAddress(hostname)) throw new Error('Invalid uploaded file URL.');

  const lookups = await Promise.allSettled([
    Deno.resolveDns(hostname, 'A'),
    Deno.resolveDns(hostname, 'AAAA'),
  ]);
  const addresses = lookups.flatMap((result) => result.status === 'fulfilled' ? result.value : []);

  if (!addresses.length || addresses.some(isBlockedAddress)) {
    throw new Error('Invalid uploaded file URL.');
  }
}

function isBlockedAddress(address) {
  const value = String(address).toLowerCase().replace(/^\[|\]$/g, '');
  const mappedIpv4 = value.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1];
  if (mappedIpv4) return isBlockedIpv4(mappedIpv4);

  if (value.includes(':')) {
    return value === '::' || value === '::1' || value.startsWith('fc') ||
      value.startsWith('fd') || /^fe[89ab]/.test(value);
  }

  return isBlockedIpv4(value);
}

function isBlockedIpv4(address) {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(address)) return false;
  const parts = address.split('.').map(Number);
  if (parts.some((part) => part < 0 || part > 255)) return true;
  const [a, b] = parts;

  return a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224;
}

const LANGUAGE_CODES = {
  english: 'en', arabic: 'ar', french: 'fr', spanish: 'es', german: 'de', italian: 'it',
  portuguese: 'pt', russian: 'ru', turkish: 'tr', persian: 'fa', urdu: 'ur', hindi: 'hi',
  chinese: 'zh', japanese: 'ja', korean: 'ko', filipino: 'tl', indonesian: 'id',
};

function normalizeRequestedLanguage(language) {
  const value = String(language || '').trim().toLowerCase();
  if (!value || value === 'auto') return '';
  if (LANGUAGE_CODES[value]) return LANGUAGE_CODES[value];
  return Object.values(LANGUAGE_CODES).includes(value) ? value : '';
}

async function readCapped(response, maxBytes) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const parts = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  return new Blob(parts);
}

function toSrt(cues) {
  return cues
    .map((segment, index) => `${index + 1}\n${formatTime(segment.start)} --> ${formatTime(segment.end)}\n${segment.text.trim()}\n`)
    .join('\n')
    .trim();
}

// Whisper sometimes returns one very long segment for a whole passage. Merging
// logic alone can never break that up, so split it on sentence ends, then on
// word chunks, keeping timing proportional to the text.
function splitOverlongSegments(segments) {
  return segments.flatMap((segment) => {
    const duration = Math.max(segment.end - segment.start, 0.01);
    const pieces = splitIntoReadablePieces(segment.text, duration);
    if (pieces.length <= 1) return [segment];

    const totalChars = pieces.reduce((sum, piece) => sum + piece.length, 0) || pieces.length;
    let cursor = segment.start;

    return pieces.map((piece, index) => {
      const isLast = index === pieces.length - 1;
      const pieceEnd = isLast
        ? segment.end
        : Math.min(segment.end, cursor + (duration * piece.length) / totalChars);
      const cue = { start: cursor, end: pieceEnd, text: piece, language: segment.language };
      cursor = pieceEnd;
      return cue;
    });
  });
}

function splitIntoReadablePieces(text, duration) {
  const fullText = String(text || '').trim();
  if (!fullText) return [];

  // One cue should never carry several sentences, so sentence ends split first.
  const sentences = fullText
    .split(/(?<=[.!?؟…])\s+/)
    .map((part) => part.trim())
    .filter(Boolean);

  const totalChars = fullText.length || 1;

  return sentences.flatMap((sentence) => {
    const sentenceDuration = (duration * sentence.length) / totalChars;
    const chunksNeeded = Math.max(
      Math.ceil(sentence.length / MAX_SEGMENT_CHARS),
      Math.ceil(sentenceDuration / MAX_SEGMENT_DURATION)
    );

    if (chunksNeeded <= 1) return [sentence];

    // A single long sentence with no punctuation still has to be broken up,
    // so chunk it on word boundaries into evenly sized pieces.
    const words = sentence.split(/\s+/).filter(Boolean);
    const wordsPerChunk = Math.ceil(words.length / chunksNeeded);
    const chunks = [];

    for (let index = 0; index < words.length; index += wordsPerChunk) {
      chunks.push(words.slice(index, index + wordsPerChunk).join(' '));
    }

    return chunks.filter(Boolean);
  });
}

// Only drop a segment when Whisper is confident it is NOT speech (silence that
// also decoded poorly) or it is an obvious runaway loop. Checking each signal
// on its own was discarding real speech, which caused missing/cut-off parts.
function dropHallucinatedSegments(rawSegments) {
  return rawSegments.filter((segment) => {
    const noSpeechProb = Number(segment.no_speech_prob);
    const avgLogprob = Number(segment.avg_logprob);
    const compressionRatio = Number(segment.compression_ratio);

    if (noSpeechProb > 0.6 && avgLogprob < -1) return false;
    if (compressionRatio > 3) return false;
    return true;
  });
}

const CUE_PAUSE = 0.45;          // natural breath / phrase pause
const CUE_SENTENCE_PAUSE = 0.15; // small pause is enough after a sentence end
const CUE_MAX_DURATION = 5.5;
const CUE_MAX_CHARS = 84;
const CUE_MIN_DISPLAY = 0.9;

// Words from Whisper carry exact timing but no punctuation; segment text has
// punctuation. Align them so cues get punctuated text with real timings, and
// remove words that belong to dropped (hallucinated) segments.
function buildTimedWords(rawWords, allSegments, keptSegments) {
  const kept = new Set(keptSegments);
  const words = rawWords
    .map((w) => ({ text: String(w.word || '').trim(), start: Number(w.start) || 0, end: Number(w.end) || 0 }))
    .filter((w) => w.text && w.end >= w.start);
  const result = [];
  let pointer = 0;

  for (const segment of allSegments) {
    const group = [];
    while (pointer < words.length && (words[pointer].start + words[pointer].end) / 2 <= Number(segment.end) + 0.05) {
      group.push(words[pointer]);
      pointer += 1;
    }
    if (!kept.has(segment)) continue;
    const tokens = String(segment.text || '').trim().split(/\s+/).filter(Boolean);
    group.forEach((word, i) => {
      result.push({ ...word, text: tokens.length === group.length ? tokens[i] : word.text });
    });
  }
  while (pointer < words.length) result.push(words[pointer++]);
  return result.map((w) => ({ ...w, language: inferLanguageFromText(w.text) }));
}

function cueChars(words) {
  return words.reduce((sum, w) => sum + w.text.length + 1, 0);
}

function buildPauseAwareCues(words) {
  // 1) Break into phrases at real pauses, sentence ends and language switches.
  const phrases = [];
  let current = [words[0]];
  for (let i = 1; i < words.length; i += 1) {
    const prev = words[i - 1];
    const word = words[i];
    const gap = word.start - prev.end;
    const sentenceEnd = /[.!?؟…]$/.test(prev.text);
    const langSwitch = prev.language && word.language && prev.language !== word.language;
    if (gap >= CUE_PAUSE || (sentenceEnd && gap >= CUE_SENTENCE_PAUSE) || langSwitch) {
      phrases.push(current);
      current = [word];
    } else {
      current.push(word);
    }
  }
  phrases.push(current);

  // 2) Split phrases that are too long at the best natural point.
  const cues = phrases.flatMap(splitLongCue);

  // 3) Merge tiny fragments into a neighbour when the speaker barely paused.
  const merged = [];
  for (const cue of cues) {
    const prev = merged[merged.length - 1];
    const tiny = cue.length < 2 || cueChars(cue) < 12;
    if (prev && tiny && cue[0].start - prev[prev.length - 1].end < 0.6 &&
        !/[.!?؟…]$/.test(prev[prev.length - 1].text) &&
        cueChars(prev) + cueChars(cue) <= CUE_MAX_CHARS &&
        cue[cue.length - 1].end - prev[0].start <= CUE_MAX_DURATION) {
      merged[merged.length - 1] = [...prev, ...cue];
    } else {
      merged.push(cue);
    }
  }
  return merged;
}

function splitLongCue(words) {
  const duration = words[words.length - 1].end - words[0].start;
  if (words.length < 4 || (duration <= CUE_MAX_DURATION && cueChars(words) <= CUE_MAX_CHARS)) return [words];

  const total = cueChars(words);
  let bestIndex = Math.floor(words.length / 2);
  let bestScore = -Infinity;
  let leftChars = 0;
  for (let i = 0; i < words.length - 1; i += 1) {
    leftChars += words[i].text.length + 1;
    if (i < 1 || i > words.length - 3) continue;
    const gap = Math.max(0, words[i + 1].start - words[i].end);
    const punct = /[.!?؟…]$/.test(words[i].text) ? 3 : /[,،;:]$/.test(words[i].text) ? 1.5 : 0;
    const balance = Math.abs(leftChars - (total - leftChars)) / total;
    const score = gap * 8 + punct - balance * 2.5;
    if (score > bestScore) { bestScore = score; bestIndex = i; }
  }
  return [...splitLongCue(words.slice(0, bestIndex + 1)), ...splitLongCue(words.slice(bestIndex + 1))];
}

function chunkWordsByCount(words, count) {
  const chunks = [];
  for (let i = 0; i < words.length; i += count) chunks.push(words.slice(i, i + count));
  return chunks;
}

function wordsToCue(words) {
  const text = words.map((w) => w.text).join(' ');
  return { start: words[0].start, end: words[words.length - 1].end, text, language: inferLanguageFromText(text) };
}

// Keep each line on screen long enough to read, without overlapping the next.
function extendCue(cue, next) {
  const limit = next ? next.start - 0.05 : cue.end + 1;
  const end = Math.max(cue.end, Math.min(cue.start + CUE_MIN_DISPLAY, limit), Math.min(cue.end + 0.25, limit));
  return { ...cue, end };
}

// Collapses the runaway "same line over and over" tail Whisper produces when it
// gets stuck, while leaving genuine repeated phrases (a line said twice) intact.
function dropRepeatedSegments(segments) {
  const result = [];
  let previousKey = '';
  let repeatCount = 0;

  for (const segment of segments) {
    const key = repeatKey(segment.text);

    if (key && key === previousKey) {
      repeatCount += 1;
      if (repeatCount >= 2) continue;
    } else {
      repeatCount = 0;
      previousKey = key;
    }

    result.push(segment);
  }

  return result;
}

function repeatKey(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Used only when Whisper returns no usable timed segments: spreads the plain
// transcript over the media duration instead of dumping it into one cue.
function buildFallbackSegments(text, duration) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);

  if (!words.length) {
    return [{ start: 0, end: 4, text: 'No speech detected' }];
  }

  const totalDuration = Number(duration) > 0 ? Number(duration) : words.length * 0.45;
  const wordDuration = totalDuration / words.length;
  const cues = [];

  for (let index = 0; index < words.length; index += FALLBACK_WORDS_PER_CUE) {
    const chunk = words.slice(index, index + FALLBACK_WORDS_PER_CUE);
    cues.push({
      start: wordDuration * index,
      end: wordDuration * (index + chunk.length),
      text: chunk.join(' '),
    });
  }

  return cues;
}

function ensureMixedLanguageSegments(rawSegments) {
  return rawSegments.flatMap((segment) => {
    const start = Number(segment.start) || 0;
    const end = Number(segment.end) || 0;
    const text = String(segment.text || '').replace(/\s+/g, ' ').trim();

    if (!text || end <= start) return [];

    const splitParts = splitMixedLanguageText(text);
    if (splitParts.length <= 1) return [{ ...segment, text }];

    const totalChars = splitParts.reduce((sum, part) => sum + part.text.length, 0) || splitParts.length;
    let cursor = start;

    return splitParts.map((part, index) => {
      const isLast = index === splitParts.length - 1;
      const ratio = part.text.length / totalChars;
      const partDuration = isLast ? Math.max(0.01, end - cursor) : Math.max(0.01, (end - start) * ratio);
      const partStart = cursor;
      const partEnd = isLast ? end : Math.min(end, cursor + partDuration);
      cursor = partEnd;

      return {
        ...segment,
        start: partStart,
        end: partEnd,
        text: part.text,
        language: part.language,
        detected_language: part.language,
      };
    });
  });
}

function buildSmartSegments(rawSegments) {
  const cleanedSegments = rawSegments
    .map((segment) => {
      const text = (segment.text || '').replace(/\s+/g, ' ').trim();
      const detectedLanguage = normalizeLanguage(segment.language || segment.lang || segment.detected_language || '');
      const inferredLanguage = inferLanguageFromText(text);

      return {
        start: Number(segment.start) || 0,
        end: Number(segment.end) || 0,
        text,
        language: detectedLanguage || inferredLanguage,
        inferredLanguage,
      };
    })
    .filter((segment) => segment.text && segment.end > segment.start);

  if (!cleanedSegments.length) return [];

  const mergedSegments = [];
  let current = { ...cleanedSegments[0] };

  for (let index = 1; index < cleanedSegments.length; index += 1) {
    const next = cleanedSegments[index];
    const pauseDuration = next.start - current.end;
    const currentDuration = current.end - current.start;
    const currentWordCount = countWords(current.text);
    const shouldSplitForLanguage = hasLanguageSwitch(current, next);
    const shouldSplitForPause = pauseDuration >= PAUSE_SPLIT_THRESHOLD;
    const shouldSplitForSentence = endsWithStrongBoundary(current.text) && pauseDuration >= 0.35;
    const shouldSplitForStrongPause = pauseDuration >= STRONG_PAUSE_SPLIT_THRESHOLD && currentWordCount >= MIN_SEGMENT_WORDS;
    const shouldSplitForLength = currentDuration >= MAX_SEGMENT_DURATION || current.text.length >= MAX_SEGMENT_CHARS;

    if (shouldSplitForLanguage || shouldSplitForPause || shouldSplitForSentence || shouldSplitForStrongPause || shouldSplitForLength) {
      mergedSegments.push(finalizeSegment(current));
      current = { ...next };
      continue;
    }

    current = mergeSegments(current, next);
  }

  mergedSegments.push(finalizeSegment(current));
  return rebalanceTinySegments(mergedSegments);
}

function normalizeLanguage(language) {
  return String(language || '').trim().toLowerCase();
}

function splitMixedLanguageText(text) {
  const tokens = String(text || '').match(/[^\s]+|\s+/g) || [];
  const parts = [];
  let currentText = '';
  let currentLanguage = '';

  for (const token of tokens) {
    const tokenLanguage = inferLanguageFromText(token) || currentLanguage;

    if (!currentText) {
      currentText = token;
      currentLanguage = tokenLanguage;
      continue;
    }

    const shouldSplit = Boolean(
      tokenLanguage &&
      currentLanguage &&
      tokenLanguage !== currentLanguage &&
      /\S/.test(token)
    );

    if (shouldSplit) {
      parts.push({ text: currentText.trim(), language: currentLanguage });
      currentText = token;
      currentLanguage = tokenLanguage;
      continue;
    }

    currentText += token;
    currentLanguage = currentLanguage || tokenLanguage;
  }

  if (currentText.trim()) {
    parts.push({ text: currentText.trim(), language: currentLanguage });
  }

  return parts.filter((part) => part.text);
}

function inferLanguageFromText(text) {
  const value = String(text || '').trim();
  if (!value) return '';

  const arabicChars = (value.match(/[\u0600-\u06FF]/g) || []).length;
  const latinChars = (value.match(/[A-Za-z]/g) || []).length;

  if (arabicChars >= 1 && arabicChars >= latinChars) return 'arabic';
  if (latinChars >= 1 && latinChars > arabicChars) return 'english';
  return '';
}

function hasLanguageSwitch(current, next) {
  const currentLanguage = normalizeLanguage(current.language || current.inferredLanguage);
  const nextLanguage = normalizeLanguage(next.language || next.inferredLanguage);
  return Boolean(currentLanguage && nextLanguage && currentLanguage !== nextLanguage);
}

function endsWithStrongBoundary(text) {
  return /[.!?؟…:;]$/.test(String(text || '').trim());
}

function countWords(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

function mergeSegments(current, next) {
  return {
    start: current.start,
    end: next.end,
    text: `${current.text} ${next.text}`.trim(),
    language: current.language || next.language,
    inferredLanguage: current.inferredLanguage || next.inferredLanguage,
  };
}

function finalizeSegment(segment) {
  return {
    start: segment.start,
    end: segment.end,
    text: String(segment.text || '').replace(/\s+/g, ' ').trim(),
    language: segment.language || segment.inferredLanguage || '',
  };
}

function rebalanceTinySegments(segments) {
  if (segments.length <= 1) return segments;

  const balanced = [];

  for (const segment of segments) {
    const previous = balanced[balanced.length - 1];
    const isTiny = segment.text.length < MIN_SEGMENT_CHARS || countWords(segment.text) < 2;
    const sameLanguageAsPrevious = previous && !hasLanguageSwitch(previous, segment);
    const canMergeBack = previous && sameLanguageAsPrevious && !endsWithStrongBoundary(previous.text);

    if (isTiny && canMergeBack) {
      balanced[balanced.length - 1] = mergeSegments(previous, segment);
      continue;
    }

    balanced.push(segment);
  }

  return balanced;
}

function splitSegmentsByWordCount(segments, wordsPerSegment) {
  const chunkedSegments = segments.flatMap((segment) => {
    const words = segment.text.split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    if (words.length <= wordsPerSegment) return [segment];

    const duration = Math.max(segment.end - segment.start, 0.01);
    const wordDuration = duration / words.length;
    const chunks = [];

    for (let index = 0; index < words.length; index += wordsPerSegment) {
      const wordChunk = words.slice(index, index + wordsPerSegment);
      chunks.push({
        start: segment.start + wordDuration * index,
        end: segment.start + wordDuration * (index + wordChunk.length),
        text: wordChunk.join(' '),
        language: segment.language || inferLanguageFromText(wordChunk.join(' ')),
      });
    }

    return chunks;
  });

  // No tiny-segment rebalancing here: the user asked for an exact word count per
  // line, and merging short chunks back would silently double some lines.
  return chunkedSegments.map(finalizeSegment);
}

function formatTime(seconds) {
  const totalMs = Math.round((Number.isFinite(seconds) ? Math.max(0, seconds) : 0) * 1000);
  const hours = Math.floor(totalMs / 3600000);
  const minutes = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const milliseconds = totalMs % 1000;

  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(milliseconds).padStart(3, '0')}`;
}
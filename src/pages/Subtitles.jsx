import { useState, useRef, useEffect } from "react";
import WorkspaceHeading from '@/components/WorkspaceHeading';
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { transcribeVideo } from "@/functions/transcribeVideo.js";
import {
  Upload,
  Video,
  FileText,
  Download,
  Edit3,
  Clock,
  CheckCircle,
  AlertCircle,
  Loader2,
  Cpu,
  Circle,
  Mic,
  Languages
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { UploadFile } from "@/integrations/Core";
import { translateText } from "@/functions/translateText";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { base44 } from "@/api/base44Client";
import { extractSpeechParts } from "@/lib/audioExtract";

// Large videos are fine: only a compressed speech track is uploaded, in ~5-minute
// parts that are transcribed separately and joined. 2 GB is the practical
// ceiling for decoding in a browser tab.
const MAX_FILE_SIZE_MB = 2048;
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;
const TRANSCRIBE_LIMIT_BYTES = 25 * 1024 * 1024;
const PART_CONCURRENCY = 3;     // parts transcribed at the same time
const CUT_BATCH_WORDS = 900;    // words per subtitle-cutting request (about 6 minutes of speech)

// Runs async jobs with a fixed number in flight, keeping results in order.
async function runLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

// SRT helpers: shift a part's cues to its place in the full recording, and join parts.
const toSeconds = (t) => { const [h, m, rest] = t.split(":"); const [sec, ms] = rest.split(","); return (+h) * 3600 + (+m) * 60 + (+sec) + (+ms) / 1000; };
const toStamp = (x) => { const v = Math.max(0, x); const h = Math.floor(v / 3600), m = Math.floor((v % 3600) / 60), sec = Math.floor(v % 60), ms = Math.round((v - Math.floor(v)) * 1000) % 1000; return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")},${String(ms).padStart(3, "0")}`; };
function parseSrt(srt) {
  return String(srt || "").replace(/\r/g, "").split(/\n\s*\n/).map((block) => {
    const lines = block.trim().split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) return null;
    const [a, b] = lines[i].split("-->").map((x) => x.trim());
    const text = lines.slice(i + 1).join("\n").trim();
    return text ? { start: toSeconds(a), end: toSeconds(b), text } : null;
  }).filter(Boolean);
}
function joinSrt(groups) {
  const cues = groups.flatMap(({ srt, offset }) => parseSrt(srt).map((c) => ({ ...c, start: c.start + offset, end: c.end + offset })));
  cues.sort((a, b) => a.start - b.start);
  cues.forEach((c, i) => { const next = cues[i + 1]; if (next && c.end > next.start - 0.08) c.end = Math.max(c.start + 0.3, next.start - 0.08); });
  return cues.map((c, i) => `${i + 1}\n${toStamp(c.start)} --> ${toStamp(c.end)}\n${c.text}\n`).join("\n").trim();
}

// Splits timed words into batches at the longest pause near each batch size.
function batchWords(words) {
  const batches = [];
  let start = 0;
  while (start < words.length) {
    let end = Math.min(words.length, start + CUT_BATCH_WORDS);
    if (end < words.length) {
      let best = end, gap = -1;
      for (let i = Math.max(start + 200, end - 150); i < end; i += 1) {
        const g = words[i + 1].start - words[i].end + (/[.!?؟…]$/.test(words[i].text) ? 1 : 0);
        if (g > gap) { gap = g; best = i + 1; }
      }
      end = best;
    }
    batches.push(words.slice(start, end));
    start = end;
  }
  return batches;
}

const AGENT_STEPS = [
  { id: 1, message: "Extracting and compressing the audio track" },
  { id: 2, message: "Uploading audio" },
  { id: 3, message: "Transcribing speech with word-level timing" },
  { id: 4, message: "Cutting subtitles by meaning and timing" },
];

const LANGUAGES = [
  { value: "english", label: "English" },
  { value: "arabic", label: "Arabic" },
  { value: "french", label: "French" },
  { value: "spanish", label: "Spanish" },
  { value: "german", label: "German" },
  { value: "italian", label: "Italian" },
  { value: "portuguese", label: "Portuguese" },
  { value: "russian", label: "Russian" },
  { value: "turkish", label: "Turkish" },
  { value: "persian", label: "Persian (Farsi)" },
  { value: "urdu", label: "Urdu" },
  { value: "hindi", label: "Hindi" },
  { value: "chinese", label: "Chinese" },
  { value: "japanese", label: "Japanese" },
  { value: "korean", label: "Korean" },
  { value: "filipino", label: "Filipino (Tagalog)" },
  { value: "indonesian", label: "Indonesian" },
];

export default function Subtitles() {
  const [file, setFile] = useState(null);
  const [dragActive, setDragActive] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [agentStep, setAgentStep] = useState(-1);
  const [subtitles, setSubtitles] = useState("");
  const [editedSubtitles, setEditedSubtitles] = useState("");
  const [error, setError] = useState(null);
  const [isEditing, setIsEditing] = useState(false);
  const [transcriptionInfo, setTranscriptionInfo] = useState(null);
  const fileInputRef = useRef(null);

  const [translateTarget, setTranslateTarget] = useState("arabic");
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [dialect, setDialect] = useState("msa");
  const [isTranslatingSub, setIsTranslatingSub] = useState(false);
  const [transcriptionLanguage, setTranscriptionLanguage] = useState("auto");
  const [segmentationMode, setSegmentationMode] = useState("auto");
  const [wordsPerSentence, setWordsPerSentence] = useState(8);
  const [sectionsCount, setSectionsCount] = useState(10);
  const [timedWords, setTimedWords] = useState(null);
  const [referenceText, setReferenceText] = useState([]);
  const [generatedSrt, setGeneratedSrt] = useState("");
  const [stepDetail, setStepDetail] = useState("");
  const [notice, setNotice] = useState("");

  const supportedFormats = [
    'video/mp4', 'video/mov', 'video/avi', 'video/x-msvideo', 'video/quicktime', 'video/x-matroska',
    'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/m4a', 'audio/x-m4a', 'audio/ogg', 'audio/webm'
  ];

  const arabicDialects = [
    { value: "msa", label: "Modern Standard (Fusha)" },
    { value: "egyptian", label: "Egyptian" },
    { value: "levantine", label: "Levantine (Shami)" },
    { value: "gulf", label: "Gulf (Khaleeji)" },
    { value: "emirati", label: "Emirati" },
    { value: "saudi", label: "Saudi" },
    { value: "maghrebi", label: "Maghrebi (Morocco/Algeria/Tunisia)" },
    { value: "iraqi", label: "Iraqi" },
    { value: "sudanese", label: "Sudanese" },
    { value: "yemeni", label: "Yemeni" }
  ];

  const progressPercent = processing && agentStep >= 0
    ? Math.min(100, Math.round(((agentStep + 1) / AGENT_STEPS.length) * 100))
    : 0;

  useEffect(() => {
    base44.auth.isAuthenticated().then(setIsAuthenticated);
  }, []);

  const handleDrag = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") {
      setDragActive(true);
    } else if (e.type === "dragleave") {
      setDragActive(false);
    }
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);

    const droppedFile = e.dataTransfer.files[0];
    if (droppedFile) {
      validateAndSetFile(droppedFile);
    }
  };

  const handleFileInput = (e) => {
    const selectedFile = e.target.files[0];
    if (selectedFile) {
      validateAndSetFile(selectedFile);
    }
  };

  const validateAndSetFile = (selectedFile) => {
    const type = selectedFile.type || "";
    const isMedia = supportedFormats.includes(type) || type.startsWith("video/") || type.startsWith("audio/") ||
      /\.(mp4|mov|m4v|mkv|avi|webm|mp3|wav|m4a|aac|ogg|opus|flac)$/i.test(selectedFile.name || "");
    if (!isMedia) {
      setError("Please upload a video or audio file (MP4, MOV, MKV, WEBM, MP3, WAV, M4A, AAC, OGG, FLAC).");
      return;
    }
    if (selectedFile.size > MAX_FILE_SIZE_BYTES) {
      setError(`File is too large. Please upload a file under ${MAX_FILE_SIZE_MB / 1024} GB.`);
      return;
    }
    setFile(selectedFile);
    setError(null);
  };

  // Long transcripts are cut in batches of about six minutes so each request stays well inside the
  // server's time limit; each batch only gets the reference text for its own stretch of audio.
  const buildSmartSubtitles = async ({ words, reference, sourceLanguage, target, onProgress = () => {} }) => {
    const parts = Array.isArray(reference) ? reference : [];
    const batches = batchWords(words);
    let done = 0;
    const results = await runLimited(batches, 2, async (batch) => {
      const a = batch[0].start, b = batch[batch.length - 1].end;
      const response = await translateText({
        mode: "subtitles",
        target_language: target,
        dialect,
        words: batch,
        reference_parts: parts.filter((p) => p.end > a - 3 && p.start < b + 3),
        reference_text: typeof reference === "string" ? reference : "",
        source_language: sourceLanguage,
      });
      if (response.data?.error) throw new Error(response.data.error);
      onProgress(++done, batches.length);
      return { srt: response.data.subtitles, offset: 0 };
    });
    return joinSrt(results);
  };

  const processVideo = async () => {
    if (!file) return;
    if (!isAuthenticated) {
      setError("Please sign in before starting transcription.");
      return;
    }

    setProcessing(true);
    setAgentStep(0);
    setStepDetail("");
    setError(null);
    setNotice("");
    setSubtitles("");
    setEditedSubtitles("");
    setGeneratedSrt("");
    setTimedWords(null);
    setReferenceText([]);
    setTranscriptionInfo(null);

    try {
      // 1. Extract the speech track in the browser, split into ~5-minute parts at quiet moments.
      let parts;
      try {
        const extracted = await extractSpeechParts(file, ({ stage, progress }) => {
          setStepDetail(stage === "encoding" ? `Compressing ${progress}%` : stage === "decoding" ? "Decoding audio" : "Reading file");
        });
        parts = extracted.parts;
      } catch (extractError) {
        // Fall back to the original file only when it is small enough to send as is.
        if (file.size > TRANSCRIBE_LIMIT_BYTES) throw extractError;
        console.warn("Audio extraction failed, sending the original file:", extractError);
        parts = [{ file, offset: 0, duration: 0 }];
      }

      // 2 + 3. Upload and transcribe every part (a few at a time), then join them on one timeline.
      setAgentStep(1);
      setStepDetail(parts.length > 1 ? `${parts.length} parts` : "");
      let transcribed = 0;
      const results = await runLimited(parts, PART_CONCURRENCY, async (part, index) => {
        const { file_url } = await UploadFile({ file: part.file });
        setAgentStep(2);
        const response = await transcribeVideo({
          file_url,
          filename: part.file.name,
          mime_type: part.file.type,
          transcription_language: transcriptionLanguage,
          words_per_segment: segmentationMode === "fixed" ? Number(wordsPerSentence) || 0 : 0,
          part_index: index,
        });
        if (response.data.error) throw new Error(response.data.error);
        transcribed += 1;
        if (parts.length > 1) setStepDetail(`Part ${transcribed} of ${parts.length} done`);
        return response.data;
      });

      const shift = (w, offset) => ({ ...w, start: w.start + offset, end: w.end + offset });
      const words = results.flatMap((r, i) => (Array.isArray(r.words) ? r.words.map((w) => shift(w, parts[i].offset)) : []));
      const referenceParts = results.map((r, i) => ({
        start: parts[i].offset,
        end: parts[i].offset + (parts[i].duration || r.duration || 0),
        text: r.reference_text || "",
      })).filter((p) => p.text && p.end > p.start);
      const language = (results.find((r) => r.language && r.language !== "unknown") || results[0])?.language || "unknown";
      const duration = parts.reduce((sum, p, i) => sum + (p.duration || results[i].duration || 0), 0);
      const result = {
        subtitles: joinSrt(results.map((r, i) => ({ srt: r.subtitles, offset: parts[i].offset }))),
        language,
        duration,
      };
      if (!words.length && !result.subtitles) throw new Error("No speech was found in this file.");
      setTimedWords(words.length ? words : null);
      setReferenceText(referenceParts);

      // 4. Cut subtitles by meaning (smart mode). The quick pause-based cut
      //    from step 3 is kept as a fallback.
      let srt = result.subtitles;
      if (segmentationMode === "auto" && words.length) {
        setAgentStep(3);
        setStepDetail("");
        try {
          srt = await buildSmartSubtitles({
            words,
            reference: referenceParts,
            onProgress: (n, total) => total > 1 && setStepDetail(`Section ${n} of ${total}`),
            sourceLanguage: result.language,
            target: "original",
          });
        } catch (cutError) {
          console.error("Smart cutting failed:", cutError);
          setNotice("Smart cutting was unavailable, so these lines were cut on speech pauses only. Use Translate or try again for the full treatment.");
        }
      }

      setAgentStep(AGENT_STEPS.length);
      setSubtitles(srt);
      setEditedSubtitles(srt);
      setGeneratedSrt(srt);
      setTranscriptionInfo({
        duration: result.duration,
        language: result.language,
        segments: srt.split('\n\n').length
      });
    } catch (error) {
      console.error("Transcription error:", error);
      const apiMsg = error?.response?.data?.error || error?.response?.data?.details?.message;
      setError(apiMsg || error.message || "Failed to transcribe file. Please check your file and try again.");
      if ((error?.response?.status || error?.status) === 401) {
        setIsAuthenticated(false);
      }
      setAgentStep(-1);
    } finally {
      setProcessing(false);
      setStepDetail("");
    }
  };

  const downloadSubtitles = (format) => {
    if (!editedSubtitles) return;

    let content = editedSubtitles;
    let filename = `${file?.name?.replace(/\.[^/.]+$/, "") || "subtitles"}.${format}`;
    let mimeType = 'text/plain';

    if (format === 'vtt') {
      content = 'WEBVTT\n\n' + content.replace(/(\d+)\n/g, '').replace(/,/g, '.');
      mimeType = 'text/vtt';
    }

    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const resetProcess = () => {
    setFile(null);
    setSubtitles("");
    setEditedSubtitles("");
    setAgentStep(-1);
    setError(null);
    setIsEditing(false);
    setProcessing(false);
    setTranscriptionInfo(null);
    setTranslateTarget("arabic");
    setDialect("msa");
    setIsTranslatingSub(false);
    setTranscriptionLanguage("auto");
    setSegmentationMode("auto");
    setTimedWords(null);
    setReferenceText([]);
    setGeneratedSrt("");
    setNotice("");
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const translateSubtitles = async () => {
    if (!editedSubtitles.trim()) return;
    setIsTranslatingSub(true);
    setError(null);

    try {
      // Untouched subtitles are rebuilt from the timed speech, so each translated
      // line is cut and timed to the words it translates. Hand-edited SRTs are
      // translated line by line instead, keeping the user's own cuts.
      const handEdited = editedSubtitles.trim() !== generatedSrt.trim();
      let translated;
      if (timedWords && !handEdited) {
        translated = await buildSmartSubtitles({
          words: timedWords,
          reference: referenceText,
          sourceLanguage: transcriptionInfo?.language || "",
          target: translateTarget,
        });
      } else {
        const response = await translateText({
          mode: "srt",
          text: editedSubtitles,
          target_language: translateTarget === "original" ? "english" : translateTarget,
          dialect,
        });
        if (response.data.error) throw new Error(response.data.error);
        translated = response.data.translation;
      }

      setEditedSubtitles(translated);
      setGeneratedSrt(translated);
      setIsEditing(false);
    } catch (err) {
      console.error("Translation error:", err);
      if ((err?.response?.status || err?.status) === 401) setIsAuthenticated(false);
      setError(err?.response?.data?.error || err.message || "Failed to translate subtitles. Please try again.");
    } finally {
      setIsTranslatingSub(false);
    }
  };

  // SRT utilities and re-segmentation helpers
  const srtTimeToSeconds = (t) => {
    const [h, m, rest] = t.split(':');
    const [s, ms] = rest.split(',');
    return (+h)*3600 + (+m)*60 + (+s) + (+ms)/1000;
  };
  const secondsToSrtTime = (sec) => {
    const safe = Math.max(0, Number(sec) || 0);
    const totalMs = Math.round(safe * 1000);
    const hours = Math.floor(totalMs / 3600000);
    const minutes = Math.floor((totalMs % 3600000) / 60000);
    const seconds = Math.floor((totalMs % 60000) / 1000);
    const ms = totalMs % 1000;
    const pad = (n, l=2) => String(n).padStart(l, '0');
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${pad(ms,3)}`;
  };
  const parseSRT = (srt) => {
    const blocks = (srt || '').trim().split(/\n\s*\n/);
    const cues = [];
    for (const block of blocks) {
      const lines = block.split('\n').map(l => l.trim());
      if (lines.length < 2) continue;
      let idx = 0;
      if (/^\d+$/.test(lines[0])) idx = 1;
      const timeMatch = lines[idx]?.match(/(\d{2}:\d{2}:\d{2},\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2},\d{3})/);
      if (!timeMatch) continue;
      const start = srtTimeToSeconds(timeMatch[1]);
      const end = srtTimeToSeconds(timeMatch[2]);
      const text = lines.slice(idx+1).join(' ').replace(/\s+/g,' ').trim();
      cues.push({ start, end, text });
    }
    return cues;
  };
  const formatSRT = (cues) => {
    return cues.map((c, i) => `${i+1}\n${secondsToSrtTime(c.start)} --> ${secondsToSrtTime(c.end)}\n${c.text}\n`).join('\n\n').trim();
  };
  const applyWordsPerSentence = () => {
    const max = Math.max(1, Number(wordsPerSentence) || 1);
    const cues = parseSRT(editedSubtitles || subtitles || '');
    if (!cues.length) return;

    const timedWords = cues.flatMap((cue) => {
      const words = cue.text.split(/\s+/).filter(Boolean);
      if (!words.length) return [];
      const duration = Math.max(cue.end - cue.start, 0.01);
      const wordDuration = duration / words.length;

      return words.map((word, index) => ({
        text: word,
        start: cue.start + wordDuration * index,
        end: cue.start + wordDuration * (index + 1),
      }));
    });

    if (!timedWords.length) return;

    const newCues = [];
    for (let index = 0; index < timedWords.length; index += max) {
      const chunk = timedWords.slice(index, index + max);
      newCues.push({
        start: chunk[0].start,
        end: chunk[chunk.length - 1].end,
        text: chunk.map((word) => word.text).join(' '),
      });
    }

    setEditedSubtitles(formatSRT(newCues));
    setIsEditing(false);
  };
  const applySectionsCount = () => {
    const n = Math.max(1, Number(sectionsCount) || 1);
    const cues = parseSRT(editedSubtitles || subtitles || '');
    if (!cues.length) return;
    const total = cues.reduce((acc, c) => acc + (c.end - c.start), 0);
    const target = total / n;
    const groups = [];
    let curGroup = [];
    let curDur = 0;
    for (const cue of cues) {
      curGroup.push(cue);
      curDur += (cue.end - cue.start);
      if (groups.length < n - 1 && curDur >= target) {
        groups.push(curGroup);
        curGroup = [];
        curDur = 0;
      }
    }
    if (curGroup.length) groups.push(curGroup);
    const newCues = groups.map(g => ({
      start: g[0].start,
      end: g[g.length - 1].end,
      text: g.map(x => x.text).join(' ').replace(/\s+/g,' ').trim()
    }));
    setEditedSubtitles(formatSRT(newCues));
    setIsEditing(false);
  };

  const AgentProgress = () => (
    <div className="space-y-3 p-4 bg-gray-900 rounded-xl border border-gray-800">
      {/* Thin progress bar for smoothness */}
      <div className="h-1 w-full bg-gray-800 rounded overflow-hidden mb-1">
        <div
          className="h-1 bg-yellow-400 transition-all duration-500 ease-out"
          style={{ width: `${progressPercent}%` }}
        />
      </div>
      <div className="flex items-center gap-3 mb-4">
        <div className="w-8 h-8 bg-gray-800 rounded-full flex items-center justify-center">
          <Cpu className="w-4 h-4 text-yellow-400" />
        </div>
        <div>
          <h4 className="font-semibold text-white">Subtitle agent</h4>
          <p className="text-sm text-gray-400">Working on your file...</p>
        </div>
      </div>

      {stepDetail && <p className="text-xs text-gray-400 -mt-2 mb-2">{stepDetail}</p>}
      {AGENT_STEPS.map((step, index) => {
        const isCompleted = agentStep > index;
        const isInProgress = agentStep === index;

        return (
          <div key={step.id} className={`flex items-center gap-3 p-2 rounded-lg transition-all ${
            isCompleted ? 'bg-green-900/20' : isInProgress ? 'bg-yellow-900/20' : 'bg-gray-900'
          }`}>
            {isCompleted ? (
              <CheckCircle className="w-4 h-4 text-green-400" />
            ) : isInProgress ? (
              <Loader2 className="w-4 h-4 text-yellow-400 animate-spin" />
            ) : (
              <Circle className="w-4 h-4 text-gray-600" />
            )}
            <span className={`text-sm ${
              isCompleted ? 'text-green-400' : isInProgress ? 'font-medium text-yellow-400' : 'text-gray-500'
            }`}>
              {step.message}
            </span>
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="studio-workspace studio-tool-page min-h-screen px-6 lg:px-10 bg-background text-foreground">
      <div className="max-w-7xl mx-auto">
        <WorkspaceHeading number="01" label="Audio & video studio" title="Subtitles" description="Upload your footage. Shape the words. Export time-synced subtitles, ready for your next edit." />

        {error && (
          <Alert variant="destructive" className="mb-8 max-w-2xl mx-auto bg-red-900 border-red-700 text-red-200">
            <AlertCircle className="h-4 w-4 text-red-400" />
            <AlertDescription className="text-red-300">{error}</AlertDescription>
          </Alert>
        )}

        <div className="grid items-start gap-4 lg:grid-cols-2">
          <Card className="studio-panel">
            <CardHeader className="studio-panel-header">
              <CardTitle className="flex items-center gap-3 text-base font-medium text-foreground">
                <Upload className="w-5 h-5 text-yellow-400" />
                Upload Video or Audio
              </CardTitle>
            </CardHeader>
            <CardContent>
              {!file ? (
                <div
                  onDragEnter={handleDrag}
                  onDragLeave={handleDrag}
                  onDragOver={handleDrag}
                  onDrop={handleDrop}
                  className={`studio-dropzone px-6 py-14 text-center transition-colors ${
                    dragActive ? 'border-primary bg-secondary' : 'border-input hover:border-primary'
                  }`}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="video/*,audio/*"
                    onChange={handleFileInput}
                    className="hidden"
                  />
                  <div className="w-12 h-12 border border-border rounded-md flex items-center justify-center mx-auto mb-6">
                    <Video className="w-8 h-8 text-yellow-400" />
                  </div>
                  <h3 className="text-lg font-semibold text-white mb-2">Drop your video or audio here</h3>
                  <p className="text-gray-400 mb-4">or click to browse</p>
                  <Button onClick={() => fileInputRef.current?.click()}
                          className="btn-primary h-11 px-6 font-medium">
                    Choose File
                  </Button>
                  <div className="mt-4 text-sm text-gray-500">
                    Supported: MP4, MOV, MKV, WEBM, MP3, WAV, M4A, AAC, OGG, FLAC. Max size: {MAX_FILE_SIZE_MB / 1024} GB
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <div className="flex items-center gap-3 p-4 bg-gray-900 rounded-xl border border-gray-700">
                    <Video className="w-8 h-8 text-yellow-400" />
                    <div className="flex-1">
                      <div className="font-medium text-white">{file.name}</div>
                      <div className="text-sm text-gray-400">
                        {(file.size / 1024 / 1024).toFixed(2)} MB
                      </div>
                    </div>
                    {subtitles ? (
                      <Badge className="bg-green-900 text-green-400 hover:bg-green-800">
                        <CheckCircle className="w-3 h-3 mr-1" />
                        Complete
                      </Badge>
                    ) : processing ? (
                      <Badge className="bg-yellow-900 text-yellow-400 hover:bg-yellow-800">
                        <Loader2 className="w-3 h-3 mr-1 animate-spin" />
                        Processing
                      </Badge>
                    ) : (
                      <Badge className="bg-gray-800 text-gray-400 border-gray-700 hover:bg-gray-700">Ready</Badge>
                    )}
                  </div>

                  {!processing && !subtitles && (
                    <div className="studio-subpanel space-y-5">
                      <div>
                        <Label className="text-gray-300 text-sm">Transcription language</Label>
                        <Select value={transcriptionLanguage} onValueChange={setTranscriptionLanguage}>
                          <SelectTrigger className="mt-2 bg-black text-white border-gray-700">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent className="bg-black border-gray-700 text-white">
                            <SelectItem value="auto">Auto detect</SelectItem>
                            {LANGUAGES.map((l) => (
                              <SelectItem key={l.value} value={l.value}>{l.label}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <p className="text-xs text-gray-500 mt-2">Choose a language up front or leave it on auto detect.</p>
                      </div>

                      <div>
                        <Label className="text-gray-300 text-sm">Segmentation mode</Label>
                        <Select value={segmentationMode} onValueChange={setSegmentationMode}>
                          <SelectTrigger className="mt-2 bg-black text-white border-gray-700">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent className="bg-black border-gray-700 text-white">
                            <SelectItem value="auto">AI smart auto</SelectItem>
                            <SelectItem value="fixed">Fixed words per segment</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      {segmentationMode === "fixed" ? (
                        <div>
                          <Label htmlFor="preprocess-wps" className="text-gray-300 text-sm">Words per segment before transcription</Label>
                          <Input
                            id="preprocess-wps"
                            type="number"
                            min={1}
                            value={wordsPerSentence}
                            onChange={(e) => setWordsPerSentence(e.target.value)}
                            className="mt-2 bg-black text-white border-gray-700"
                          />
                          <p className="text-xs text-gray-500 mt-2">Use this when you want a consistent line length.</p>
                        </div>
                      ) : (
                        <p className="text-sm text-gray-400 leading-relaxed">
                          AI smart auto cuts one-line subtitles on meaning, pauses and reading speed, corrects misheard words, and times each line to the exact words spoken.
                        </p>
                      )}
                    </div>
                  )}

                  {processing && <AgentProgress />}

                  {transcriptionInfo && (
                    <div className="p-3 bg-yellow-900/20 border border-yellow-800 rounded-xl">
                      <div className="flex items-center gap-2 mb-2">
                        <CheckCircle className="w-5 h-5 text-yellow-400" />
                        <span className="text-yellow-300 font-medium">Transcription Complete!</span>
                      </div>
                      <div className="text-sm text-yellow-400">
                        Duration: {Math.round(transcriptionInfo.duration)}s &bull;
                        Language: {transcriptionInfo.language} &bull;
                        Segments: {transcriptionInfo.segments} &bull;
                        Mode: {segmentationMode === "auto" ? "AI smart auto" : "Fixed words"} &bull;
                        Input: {transcriptionLanguage === "auto" ? "Auto detect" : transcriptionLanguage}
                      </div>
                    </div>
                  )}

                  {notice && (
                    <p className="text-xs text-yellow-300/80 leading-relaxed">{notice}</p>
                  )}

                  {!processing && !subtitles && (
                    isAuthenticated ? (
                      <Button onClick={processVideo} 
                              className="w-full btn-primary font-medium h-11 px-4">
                        <Mic className="w-4 h-4 mr-2" />
                        Generate subtitles
                      </Button>
                    ) : (
                      <Button onClick={() => base44.auth.redirectToLogin(window.location.href)}
                              className="w-full btn-primary font-medium h-11 px-4">
                        <Mic className="w-4 h-4 mr-2" />
                        Sign In to Transcribe
                      </Button>
                    )
                  )}

                  {!processing && (
                    <Button
                      variant="outline"
                      onClick={resetProcess}
                      className="w-full btn-outline-dark text-white"
                    >
                      Process Different File
                    </Button>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          <Card className="studio-panel">
            <CardHeader className="studio-panel-header">
              <CardTitle className="flex items-center gap-3 text-base font-medium text-foreground">
                <FileText className="w-5 h-5 text-yellow-400" />
                Transcribed Subtitles
              </CardTitle>
            </CardHeader>
            <CardContent>
              {subtitles ? (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Clock className="w-4 h-4 text-gray-400" />
                      <span className="text-sm text-gray-400">
                        {editedSubtitles.split('\n\n').length} segments
                      </span>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setIsEditing(!isEditing)}
                      className="btn-outline-dark text-white"
                    >
                      <Edit3 className="w-4 h-4 mr-2" />
                      {isEditing ? 'Preview' : 'Edit'}
                    </Button>
                  </div>

                  {isEditing ? (
                    <Textarea
                      value={editedSubtitles}
                      onChange={(e) => setEditedSubtitles(e.target.value)}
                      className="min-h-[300px] font-mono text-sm bg-gray-800 text-gray-300 border-gray-700 focus:border-yellow-400"
                    />
                  ) : (
                    <div className="studio-subpanel max-h-[320px] overflow-y-auto">
                      <pre className="text-sm whitespace-pre-wrap font-mono text-gray-300">
                        {editedSubtitles}
                      </pre>
                    </div>
                  )}

                  <div className="flex gap-2">
                    <Button
                      onClick={() => downloadSubtitles('srt')}
                      className="flex-1 btn-primary font-medium h-11 px-4"
                    >
                      <Download className="w-4 h-4 mr-2" />
                      Download SRT
                    </Button>
                    <Button
                      onClick={() => downloadSubtitles('vtt')}
                      variant="outline"
                      className="flex-1 btn-outline-dark text-white"
                    >
                      <Download className="w-4 h-4 mr-2" />
                      Download VTT
                    </Button>
                  </div>

                  {/* Translate Subtitles Panel */}
                  <div className="studio-subpanel mt-3">
                    <div className="flex items-center gap-2 mb-3">
                      <Languages className="w-4 h-4 text-yellow-400" />
                      <span className="text-sm text-gray-300">Translate subtitles</span>
                    </div>
                    <div className="grid sm:grid-cols-3 gap-3">
                      <div className="sm:col-span-1">
                        <Select value={translateTarget} onValueChange={setTranslateTarget}>
                          <SelectTrigger className="bg-black text-white border-gray-700">
                            <SelectValue placeholder="Target language" />
                          </SelectTrigger>
                          <SelectContent className="bg-black border-gray-700 text-white">
                            {timedWords && editedSubtitles.trim() === generatedSrt.trim() && (
                              <SelectItem value="original">Original language (re-cut)</SelectItem>
                            )}
                            {LANGUAGES.map((l) => (
                              <SelectItem key={l.value} value={l.value}>{l.label}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      {translateTarget === "arabic" && (
                        <div className="sm:col-span-1">
                          <Select value={dialect} onValueChange={setDialect}>
                            <SelectTrigger className="bg-black text-white border-gray-700">
                              <SelectValue placeholder="Dialect" />
                            </SelectTrigger>
                            <SelectContent className="bg-black border-gray-700 text-white">
                              {arabicDialects.map((d) => (
                                <SelectItem key={d.value} value={d.value}>{d.label}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      )}

                      <div className="sm:col-span-1">
                        <Button
                          onClick={translateSubtitles}
                          disabled={isTranslatingSub || !editedSubtitles.trim()}
                          className="w-full btn-primary"
                        >
                          {isTranslatingSub ? (
                            <>
                              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                              Translating...
                            </>
                          ) : (
                            "Translate"
                          )}
                        </Button>
                      </div>
                    </div>
                    <p className="text-xs text-gray-500 mt-2">
                      {timedWords && editedSubtitles.trim() === generatedSrt.trim()
                        ? "Each translated line is re-cut and re-timed to the words it translates."
                        : "You edited these subtitles, so your cuts and timings are kept and only the text is translated."}
                    </p>
                  </div>

                  {/* Resection Controls */}
                  <div className="studio-subpanel mt-3">
                    <div className="flex items-center gap-2 mb-3">
                      <span className="text-sm text-gray-300">Resegment subtitles</span>
                    </div>
                    <div className="grid sm:grid-cols-3 gap-3 items-end">
                      <div className="sm:col-span-1">
                        <Label htmlFor="wps" className="text-gray-300 text-sm">Words per sentence</Label>
                        <Input id="wps" type="number" min={1} value={wordsPerSentence} onChange={(e)=>setWordsPerSentence(e.target.value)} className="mt-1 bg-black text-white border-gray-700" />
                      </div>
                      <div className="sm:col-span-1">
                        <Label htmlFor="sections" className="text-gray-300 text-sm">Number of sections</Label>
                        <Input id="sections" type="number" min={1} value={sectionsCount} onChange={(e)=>setSectionsCount(e.target.value)} className="mt-1 bg-black text-white border-gray-700" />
                      </div>
                      <div className="sm:col-span-1 flex gap-2">
                        <Button onClick={applyWordsPerSentence} disabled={!editedSubtitles.trim()} className="w-full btn-primary">
                          Apply words/line
                        </Button>
                      </div>
                    </div>
                    <div className="mt-2 grid sm:grid-cols-2 gap-2">
                      <Button variant="outline" onClick={applySectionsCount} disabled={!editedSubtitles.trim()} className="btn-outline-dark text-white">
                        Apply sections count
                      </Button>
                      <Button variant="outline" onClick={()=>setEditedSubtitles(subtitles)} disabled={!subtitles} className="btn-outline-dark text-white">
                        Reset to original segmentation
                      </Button>
                    </div>
                    <p className="text-xs text-gray-500 mt-2">
                      Timestamps are merged across grouped segments to keep sync close to the original.
                    </p>
                  </div>
                </div>
              ) : (
                <div className="flex min-h-[320px] flex-col items-center justify-center px-5 py-12 text-center text-muted-foreground">
                  <div className="mb-6 border border-border p-4"><Mic className="h-7 w-7 text-primary" strokeWidth={1.4} /></div>
                  <p>Upload a video or audio file to extract subtitles</p>
                  <p className="text-sm mt-2 text-gray-600">Videos up to 2 GB. Only the audio is uploaded.</p>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
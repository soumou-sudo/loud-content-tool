import { useEffect, useRef, useState } from "react";
import { motion, useAnimationControls, useReducedMotion } from "framer-motion";
import { Button } from "@/components/ui/button";

// Upload box played as a basketball shot. A dropped or chosen file lands on the
// court as a card. Pull it back like a slingshot: a dotted aim line shows where
// it's headed, and the further you pull, the harder it flies. Let go to shoot.
// The file is accepted only when the card drops through the rim. A miss sends it
// back to try again, and rim hits bounce off for real. After a few misses a quiet "skip the shot" link
// appears so nobody is ever locked out of their work, and people who prefer
// reduced motion get the file straight away.
//
// Props: check(file) -> error message or null; onFile(file); onError(message);
// accept: input accept string; hint: small print under the button.

const CARD_W = 52;
const CARD_H = 64;
const RADIUS = 22;             // card treated as a ball of this radius for rim hits
const HOOP_W = 140;            // rim width
const RIM_R = 5;               // rim end thickness
const BOARD_TOP = 112;         // backboard top inside the box
const RIM_Y = BOARD_TOP + 92 - 6;
const RIM_CY = RIM_Y + 5;      // rim centre line
const GRAVITY = 2000;          // px/s²
const MAX_PULL = 150;          // px: longest slingshot pull
const POWER = 12;              // launch speed per pixel of pull (px/s)
const MIN_PULL = 18;           // shorter pulls cancel instead of shooting
const AIM_REACH = 1.3;          // aim line length per pixel of pull
const SHOT_ZONE = RIM_CY + 70; // the card rests below this line
const SKIP_AFTER = 3;

function extOf(name = "") {
  const m = /\.([a-z0-9]{2,5})$/i.exec(name);
  return m ? m[1].toUpperCase() : "FILE";
}

export default function HoopDropzone({ check, onFile, onError, accept, hint }) {
  const box = useRef(null);
  const input = useRef(null);
  const cardEl = useRef(null);
  const net = useAnimationControls();
  const reduce = useReducedMotion();
  const [drag, setDrag] = useState(false);
  const [ball, setBall] = useState(null);      // { file, ext } waiting on the court
  const [phase, setPhase] = useState("idle");  // idle | ready | held | flying | scored
  const [misses, setMisses] = useState(0);
  const [score, setScore] = useState(0);
  const [plusOne, setPlusOne] = useState(0);
  const [trail, setTrail] = useState([]);
  const [aim, setAim] = useState([]);
  const [message, setMessage] = useState("");
  const ballRef = useRef(null);

  // Physics state lives in a ref so the animation loop never waits on React.
  const s = useRef({ x: 0, y: 0, vx: 0, vy: 0, rot: 0, spin: 0, home: { x: 0, y: 0 }, samples: [], raf: 0, scale: 1, opacity: 1 });

  const size = () => {
    const r = box.current.getBoundingClientRect();
    return { r, w: r.width, h: r.height, hx: r.width / 2 };
  };

  const paint = () => {
    const st = s.current, el = cardEl.current;
    if (!el) return;
    el.style.transform = `translate(${st.x - CARD_W / 2}px, ${st.y - CARD_H / 2}px) rotate(${st.rot}deg) scale(${st.scale})`;
    el.style.opacity = String(st.opacity);
  };

  useEffect(() => () => cancelAnimationFrame(s.current.raf), []);
  useEffect(() => { if (ball) paint(); }, [ball, phase]);

  function place(clientX, clientY) {
    const { r, w, h } = size();
    const st = s.current;
    // Rest the card on the shooting line, below where it was dropped, with room to pull back.
    const x = clientX != null ? clientX - r.left : Math.max(70, w * 0.18);
    st.home = { x: Math.min(Math.max(x, CARD_W), w - CARD_W), y: Math.min(SHOT_ZONE + 56, h - MAX_PULL * 0.6 - CARD_H / 2) };
    Object.assign(st, { x: st.home.x, y: st.home.y, vx: 0, vy: 0, rot: -6, spin: 0, scale: 1, opacity: 1 });
  }

  function take(file, clientX, clientY) {
    if (!file || phase === "flying" || phase === "scored") return;
    const error = check(file);
    if (error) { onError(error); return; }
    if (reduce) { onFile(file); return; }
    cancelAnimationFrame(s.current.raf);
    place(clientX, clientY);
    ballRef.current = file;
    setBall({ file, ext: extOf(file.name) });
    setMisses(0);
    setTrail([]);
    setPhase("ready");
    setMessage("Pull the file back to aim, let go to shoot");
  }

  // ---- aiming: pull the card back like a slingshot; the aim line follows ----
  const pull = (e) => {
    const { r } = size();
    const st = s.current;
    let dx = e.clientX - r.left - st.home.x, dy = e.clientY - r.top - st.home.y;
    const d = Math.hypot(dx, dy);
    if (d > MAX_PULL) { dx *= MAX_PULL / d; dy *= MAX_PULL / d; }
    // Keep the pulled card inside the court.
    const { w, h } = size();
    dx = Math.min(Math.max(dx, CARD_W / 2 - st.home.x), w - CARD_W / 2 - st.home.x);
    dy = Math.min(dy, h - CARD_H / 2 - st.home.y);
    return { dx, dy, d: Math.hypot(dx, dy) };
  };
  const down = (e) => {
    if (phase !== "ready") return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setTrail([]);
    setPhase("held");
    setMessage("");
  };
  const move = (e) => {
    if (phase !== "held") return;
    const st = s.current;
    const { dx, dy, d } = pull(e);
    st.x = st.home.x + dx; st.y = st.home.y + dy;
    st.rot = -6 + dx * 0.08;
    st.scale = 1 - d / MAX_PULL * 0.08;
    paint();
    if (d < MIN_PULL) { setAim([]); return; }
    // Predict the start of the flight. The line grows with the pull (more pull, longer line)
    // but stops well short of the hoop, so it aims the shot without giving away the landing.
    const vx = -dx * POWER, vy = -dy * POWER, pts = [], reach = d * AIM_REACH;
    let len = 0, px = st.home.x, py = st.home.y;
    for (let t = 0.02; t <= 1.5 && len < reach; t += 0.02) {
      const x = st.home.x + vx * t, y = st.home.y + vy * t + 0.5 * GRAVITY * t * t;
      len += Math.hypot(x - px, y - py); px = x; py = y;
      if (pts.length === 0 || Math.hypot(x - pts[pts.length - 1].x, y - pts[pts.length - 1].y) >= 14) pts.push({ x, y });
    }
    setAim(pts);
  };
  const up = (e) => {
    if (phase !== "held") return;
    const st = s.current;
    const { dx, dy, d } = pull(e);
    setAim([]);
    st.scale = 1;
    if (d < MIN_PULL || dy <= 0) { // barely pulled, or pulled upward: no shot
      st.x = st.home.x; st.y = st.home.y; st.rot = -6; paint();
      setPhase("ready");
      setMessage("Pull it down and back, then let go");
      return;
    }
    Object.assign(st, { x: st.home.x, y: st.home.y, vx: -dx * POWER, vy: -dy * POWER, spin: -dx * 4 });
    setPhase("flying");
    fly();
  };

  // ---- flight: gravity, rim bounces, score or miss ----
  function fly() {
    const st = s.current;
    const { w, h, hx } = size();
    const left = { x: hx - HOOP_W / 2, y: RIM_CY }, right = { x: hx + HOOP_W / 2, y: RIM_CY };
    let last = performance.now(), lastTrail = 0, dots = [];
    const step = (now) => {
      const dt = Math.min(0.032, (now - last) / 1000);
      last = now;
      const prevY = st.y;
      st.vy += GRAVITY * dt;
      st.x += st.vx * dt;
      st.y += st.vy * dt;
      st.rot += st.spin * dt;

      // Rim ends behave like small posts the card can clip and bounce off.
      for (const p of [left, right]) {
        const dx = st.x - p.x, dy = st.y - p.y, d = Math.hypot(dx, dy), min = RADIUS * 0.4 + RIM_R;
        if (d < min && d > 0) {
          const nx = dx / d, ny = dy / d, dot = st.vx * nx + st.vy * ny;
          if (dot < 0) { st.vx -= 1.6 * dot * nx; st.vy -= 1.6 * dot * ny; st.spin = -st.spin * 0.7; }
          st.x = p.x + nx * min; st.y = p.y + ny * min;
          net.start({ rotate: [0, -2, 1.5, 0], transition: { duration: 0.3 } });
        }
      }

      // Score: crossing the rim line on the way down, inside the rim.
      if (prevY < RIM_CY && st.y >= RIM_CY && st.vy > 0 && st.x > left.x + RIM_R && st.x < right.x - RIM_R) {
        scored();
        return;
      }

      if (now - lastTrail > 45) {
        lastTrail = now;
        dots = [...dots.slice(-40), { x: st.x, y: st.y, id: now }];
        setTrail(dots);
      }
      paint();

      // Out of play: off the sides or below the court. Back to the line.
      if (st.y > h + CARD_H || st.x < -CARD_W * 2 || st.x > w + CARD_W * 2) {
        missed();
        return;
      }
      st.raf = requestAnimationFrame(step);
    };
    st.raf = requestAnimationFrame(step);
  }

  function missed() {
    const st = s.current;
    setMisses((m) => m + 1);
    // The last shot's trail stays on screen (faded) so the next throw can be adjusted.
    Object.assign(st, { x: st.home.x, y: st.home.y, vx: 0, vy: 0, rot: -6, scale: 0.6, opacity: 0 });
    paint();
    const start = performance.now();
    const pop = (now) => {
      const t = Math.min(1, (now - start) / 220);
      st.scale = 0.6 + 0.4 * t; st.opacity = t; paint();
      if (t < 1) st.raf = requestAnimationFrame(pop);
    };
    st.raf = requestAnimationFrame(pop);
    setPhase("ready");
    setMessage("Missed! The file didn't go in. Shoot again");
  }

  function scored() {
    const st = s.current;
    const { hx } = size();
    setTrail([]);
    setPhase("scored");
    setMessage("");
    net.start({ scaleY: [1, 1.3, 0.92, 1.04, 1], transition: { duration: 0.45 } });
    setScore((n) => n + 1);
    setPlusOne((n) => n + 1);
    const x0 = st.x, y0 = st.y, start = performance.now();
    const sink = (now) => {
      const t = Math.min(1, (now - start) / 420);
      st.x = x0 + (hx - x0) * t;
      st.y = y0 + 95 * t;
      st.scale = 1 - 0.4 * t;
      st.opacity = 1 - t * t;
      st.rot += 4;
      paint();
      if (t < 1) { st.raf = requestAnimationFrame(sink); return; }
      setTimeout(() => { const f = ballRef.current; reset(); if (f) onFile(f); }, 380);
    };
    st.raf = requestAnimationFrame(sink);
  }

  function reset() {
    cancelAnimationFrame(s.current.raf);
    ballRef.current = null;
    setBall(null); setPhase("idle"); setTrail([]); setMessage("");
  }

  const skip = () => { const f = ballRef.current; reset(); if (f) onFile(f); };

  const onDrag = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") setDrag(true);
    else if (e.type === "dragleave" && !box.current?.contains(e.relatedTarget)) setDrag(false);
  };
  const onDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setDrag(false);
    take(e.dataTransfer.files?.[0], e.clientX, e.clientY);
  };

  const playing = !!ball;

  return (
    <div
      ref={box}
      onDragEnter={onDrag}
      onDragLeave={onDrag}
      onDragOver={onDrag}
      onDrop={onDrop}
      className={`studio-dropzone relative select-none overflow-hidden px-6 pt-8 pb-8 text-center transition-colors ${
        drag ? "border-primary bg-secondary" : "border-input hover:border-primary"
      }`}
      style={{ minHeight: 540, touchAction: playing ? "none" : "auto" }}
    >
      <input ref={input} type="file" accept={accept} className="hidden"
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; take(f); }} />

      {score > 0 && (
        <div className="absolute right-4 top-4 rounded-full border border-border bg-background/80 px-3 py-1 text-xs text-muted-foreground">
          Uploaded <span className="ml-1 font-semibold text-foreground">{score}</span>
        </div>
      )}

      <h3 className="mx-auto max-w-[80%] truncate text-lg font-semibold text-white">
        {playing ? ball.file.name : "Drop your video or audio here"}
      </h3>
      <p className="mt-1 text-sm text-gray-400">
        {playing ? "Score to upload" : drag ? "Let go, then take the shot" : "then take the shot"}
      </p>

      {/* Backboard and the back of the rim sit behind the card; the net and the front of the rim sit in front. */}
      <div aria-hidden className="pointer-events-none absolute left-1/2 -translate-x-1/2" style={{ top: BOARD_TOP, width: 180 }}>
        <div className={`mx-auto rounded-sm border-2 transition-colors ${drag ? "border-primary" : "border-orange-500/80"}`}
          style={{ width: 150, height: 92 }}>
          <div className="mx-auto mt-[34px] h-[34px] w-[58px] rounded-[2px] border-2 border-orange-500/60" />
        </div>
        <div className="mx-auto -mt-[6px] h-[10px] rounded-[50%] border-[3px] border-orange-500" style={{ width: HOOP_W }} />
      </div>

      {aim.map((p, i) => (
        <span key={`aim${i}`} aria-hidden
          className="pointer-events-none absolute z-10 h-[6px] w-[6px] rounded-full bg-primary"
          style={{ left: p.x - 3, top: p.y - 3, opacity: 0.9 - (i / aim.length) * 0.75 }} />
      ))}

      {trail.map((p, i) => (
        <span key={p.id} aria-hidden
          className="pointer-events-none absolute h-[5px] w-[5px] rounded-full bg-orange-400"
          style={{ left: p.x - 2.5, top: p.y - 2.5, opacity: (phase === "flying" ? 0.25 + (i / trail.length) * 0.6 : 0.3) }} />
      ))}

      {playing && (
        <div className="pointer-events-none absolute inset-x-0 border-t border-dashed border-gray-700" style={{ top: SHOT_ZONE }}>
          <span className="absolute right-3 -top-5 text-[10px] uppercase tracking-wider text-gray-600">Pull back to shoot</span>
        </div>
      )}

      {playing && (
        <div ref={cardEl}
          onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
          role="button" aria-label={`Throw ${ball.file.name} into the hoop`}
          className={`absolute left-0 top-0 z-10 flex flex-col items-center justify-end rounded-md border border-gray-300 bg-white pb-2 shadow-lg ${
            phase === "ready" ? "cursor-grab" : phase === "held" ? "cursor-grabbing" : "pointer-events-none"
          }`}
          style={{ width: CARD_W, height: CARD_H, touchAction: "none", willChange: "transform" }}>
          <div className="absolute left-2 right-3 top-3 space-y-1">
            <div className="h-[3px] rounded bg-gray-200" />
            <div className="h-[3px] rounded bg-gray-200" />
            <div className="h-[3px] w-2/3 rounded bg-gray-200" />
          </div>
          <span className="rounded-sm bg-red-500 px-1 text-[8px] font-bold leading-[13px] text-white">{ball.ext}</span>
          {phase === "ready" && (
            <motion.span aria-hidden className="pointer-events-none absolute -inset-2 rounded-lg border-2 border-primary/60"
              animate={{ opacity: [0.2, 0.9, 0.2] }} transition={{ duration: 1.4, repeat: Infinity }} />
          )}
        </div>
      )}

      <div aria-hidden className="pointer-events-none absolute left-1/2 z-20 -translate-x-1/2" style={{ top: RIM_Y }}>
        <div className="mx-auto h-[10px] rounded-[50%] border-[3px] border-orange-500 [clip-path:inset(50%_0_0_0)]" style={{ width: HOOP_W }} />
        <motion.svg animate={net} style={{ originY: 0 }} width={HOOP_W - 10} height="74" viewBox="0 0 122 74" className="mx-auto -mt-[2px] block">
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <path key={`a${i}`} d={`M${4 + i * 19} 0 L${24 + i * 12} 70`} stroke="rgb(156 163 175 / 0.7)" strokeWidth="1.2" fill="none" />
          ))}
          {[16, 34, 52].map((y, i) => (
            <path key={`r${i}`} d={`M${4 + i * 8} ${y} Q61 ${y + 6} ${118 - i * 8} ${y}`} stroke="rgb(156 163 175 / 0.45)" strokeWidth="1" fill="none" />
          ))}
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <path key={`b${i}`} d={`M${118 - i * 19} 0 L${98 - i * 12} 70`} stroke="rgb(156 163 175 / 0.7)" strokeWidth="1.2" fill="none" />
          ))}
        </motion.svg>
      </div>

      {plusOne > 0 && (
        <motion.span key={plusOne} aria-hidden
          className="pointer-events-none absolute z-30 text-2xl font-bold text-primary"
          style={{ left: "calc(50% + 84px)", top: RIM_Y - 52 }}
          initial={{ opacity: 0, y: 8, scale: 0.8 }} animate={{ opacity: [0, 1, 1, 0], y: [8, -6, -14, -24], scale: [0.8, 1.1, 1, 1] }}
          transition={{ duration: 1.1 }}>+1</motion.span>
      )}

      <div className="absolute inset-x-6 bottom-6" aria-live="polite">
        {playing ? (
          <>
            <p className={`text-sm ${message.startsWith("Missed") ? "text-orange-400" : "text-gray-400"}`}>{message || "\u00a0"}</p>
            <div className="mt-2 flex items-center justify-center gap-4 text-xs text-gray-500">
              <button type="button" className="underline-offset-2 hover:text-gray-300 hover:underline" onClick={() => { setAim([]); reset(); }}>
                Choose another file
              </button>
              {misses >= SKIP_AFTER && (
                <button type="button" className="underline-offset-2 hover:text-gray-300 hover:underline" onClick={skip}>
                  Skip the shot
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <Button onClick={() => input.current?.click()} className="btn-primary h-11 px-6 font-medium">
              Choose File
            </Button>
            {hint && <div className="mt-4 text-sm text-gray-500">{hint}</div>}
          </>
        )}
      </div>
    </div>
  );
}

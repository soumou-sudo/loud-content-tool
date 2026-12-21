import { useRef, useState } from "react";
import { motion, useAnimationControls, useReducedMotion } from "framer-motion";
import { Button } from "@/components/ui/button";

// Upload dropzone that turns every upload into a shot at a basketball hoop.
// A dropped or chosen file flies in an arc from where it was released, drops
// through the net and scores (+1); a file the tool can't take bounces off the
// rim instead. The file is only handed over once the shot lands, and people who
// prefer reduced motion get the file straight away with no animation.
//
// Props: check(file) -> error message or null; onFile(file); onError(message);
// accept: input accept string; hint: small print under the button.

const CARD_W = 52;
const CARD_H = 64;
const HOOP_W = 132; // rim width
const SHOT_MS = 950;
const BOARD_TOP = 112; // backboard top inside the dropzone
const RIM_Y = BOARD_TOP + 92 - 6; // top of the rim ellipse

function extOf(name = "") {
  const m = /\.([a-z0-9]{2,5})$/i.exec(name);
  return m ? m[1].toUpperCase() : "FILE";
}

export default function HoopDropzone({ check, onFile, onError, accept, hint }) {
  const box = useRef(null);
  const input = useRef(null);
  const card = useAnimationControls();
  const net = useAnimationControls();
  const reduce = useReducedMotion();
  const [drag, setDrag] = useState(false);
  const [shot, setShot] = useState(null); // { id, ext, trail: [{x,y}] }
  const shots = useRef(0);
  const [score, setScore] = useState(0);
  const [plusOne, setPlusOne] = useState(0);
  const busy = useRef(false);

  const hoop = () => {
    const r = box.current.getBoundingClientRect();
    // Rim centre: horizontally centred, fixed distance from the top (matches the layout below).
    return { w: r.width, h: r.height, x: r.width / 2, y: RIM_Y + 5 };
  };

  async function take(file, clientX, clientY) {
    if (!file || busy.current) return;
    const error = check(file);
    if (reduce || !box.current) {
      if (error) onError(error); else onFile(file);
      return;
    }
    busy.current = true;
    const r = box.current.getBoundingClientRect();
    const { w, h, x: hx, y: hy } = hoop();
    // Release point: where the file was dropped, or the lower-left corner for the file picker.
    const x0 = clientX != null ? Math.min(Math.max(clientX - r.left, CARD_W), w - CARD_W) : Math.max(48, w * 0.14);
    const y0 = clientY != null ? Math.min(Math.max(clientY - r.top, hy + 40), h - CARD_H / 2) : h - CARD_H / 2 - 16;
    const apexY = Math.max(70, hy - 105);
    const apexX = x0 + (hx - x0) * 0.62;
    // Dotted trail along the arc (quadratic Bezier through the apex), shown as the card flies.
    const trail = Array.from({ length: 11 }, (_, i) => {
      const t = i / 10;
      const cx = 2 * apexX - (x0 + hx) / 2, cy = 2 * apexY - (y0 + hy) / 2;
      return { x: (1 - t) ** 2 * x0 + 2 * (1 - t) * t * cx + t * t * hx, y: (1 - t) ** 2 * y0 + 2 * (1 - t) * t * cy + t * t * (hy - 8) };
    });
    setShot({ id: ++shots.current, ext: extOf(file.name), trail });
    const toCard = (x, y) => ({ x: x - CARD_W / 2, y: y - CARD_H / 2 });
    const a = toCard(x0, y0), b = toCard(apexX, apexY), c = toCard(hx, hy - 8);
    await card.set({ ...a, opacity: 1, rotate: -8, scale: 1 });
    if (!error) {
      const d = toCard(hx, hy + 70), e = toCard(hx, hy + 150);
      const flight = card.start({
        x: [a.x, b.x, c.x, d.x, e.x], y: [a.y, b.y, c.y, d.y, e.y],
        rotate: [-8, 160, 330, 360, 360], scale: [1, 0.95, 0.72, 0.62, 0.6], opacity: [1, 1, 1, 1, 0],
        transition: { duration: SHOT_MS / 1000, times: [0, 0.42, 0.7, 0.86, 1], ease: "easeInOut" },
      });
      setTimeout(() => {
        net.start({ scaleY: [1, 1.28, 0.92, 1.04, 1], transition: { duration: 0.45 } });
        setScore((s) => s + 1);
        setPlusOne((n) => n + 1);
      }, SHOT_MS * 0.72);
      await flight;
      setShot(null);
      // Let the +1 land before the dropzone makes way for the file.
      await new Promise((res) => setTimeout(res, 380));
      busy.current = false;
      onFile(file);
    } else {
      // Off the rim: clip the front of the hoop, bounce out and fall away.
      const rim = toCard(hx + HOOP_W / 2 - 6, hy - 14);
      const out = toCard(Math.min(w - CARD_W / 2, hx + HOOP_W / 2 + 70), hy - 60);
      const floor = toCard(Math.min(w - CARD_W / 2, hx + HOOP_W / 2 + 110), h + CARD_H);
      await card.start({
        x: [a.x, b.x, rim.x, out.x, floor.x], y: [a.y, b.y, rim.y, out.y, floor.y],
        rotate: [-8, 150, 300, 380, 470], scale: [1, 0.95, 0.75, 0.75, 0.75], opacity: [1, 1, 1, 1, 0],
        transition: { duration: 1.15, times: [0, 0.38, 0.62, 0.78, 1], ease: "easeInOut" },
      });
      net.start({ rotate: [0, -3, 2, 0], transition: { duration: 0.35 } });
      setShot(null);
      busy.current = false;
      onError(error);
    }
  }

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

  return (
    <div
      ref={box}
      onDragEnter={onDrag}
      onDragLeave={onDrag}
      onDragOver={onDrag}
      onDrop={onDrop}
      className={`studio-dropzone relative overflow-hidden px-6 pt-8 pb-8 text-center transition-colors ${
        drag ? "border-primary bg-secondary" : "border-input hover:border-primary"
      }`}
      style={{ minHeight: 470 }}
    >
      <input ref={input} type="file" accept={accept} className="hidden"
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; take(f); }} />

      {score > 0 && (
        <div className="absolute right-4 top-4 rounded-full border border-border bg-background/80 px-3 py-1 text-xs text-muted-foreground">
          Uploaded <span className="ml-1 font-semibold text-foreground">{score}</span>
        </div>
      )}

      <h3 className="text-lg font-semibold text-white">Drop your video or audio here</h3>
      <p className="mt-1 text-sm text-gray-400">{drag ? "Let go to take the shot" : "or take the shot"}</p>

      {/* Hoop: backboard and back of the rim sit behind the flying file; the net and the front of the rim sit in front of it. */}
      <div aria-hidden className="pointer-events-none absolute left-1/2 -translate-x-1/2" style={{ top: BOARD_TOP, width: 180 }}>
        <div className={`mx-auto rounded-sm border-2 transition-colors ${drag ? "border-primary" : "border-orange-500/80"}`}
          style={{ width: 150, height: 92 }}>
          <div className="mx-auto mt-[34px] h-[34px] w-[58px] rounded-[2px] border-2 border-orange-500/60" />
        </div>
        <div className="mx-auto -mt-[6px] h-[10px] rounded-[50%] border-[3px] border-orange-500" style={{ width: HOOP_W }} />
      </div>

      {shot && shot.trail.map((p, i) => (
        <motion.span key={`${shot.id}-${i}`} aria-hidden
          className="pointer-events-none absolute h-[5px] w-[5px] rounded-full bg-orange-400/70"
          style={{ left: p.x - 2.5, top: p.y - 2.5 }}
          initial={{ opacity: 0 }} animate={{ opacity: [0, 0.9, 0] }}
          transition={{ duration: 0.9, delay: (i / 10) * 0.45 }} />
      ))}

      {shot && (
        <motion.div aria-hidden animate={card} initial={false}
          className="pointer-events-none absolute left-0 top-0 z-10 flex flex-col items-center justify-end rounded-md border border-gray-300 bg-white pb-2 shadow-lg"
          style={{ width: CARD_W, height: CARD_H }}>
          <div className="absolute left-2 right-3 top-3 space-y-1">
            <div className="h-[3px] rounded bg-gray-200" />
            <div className="h-[3px] rounded bg-gray-200" />
            <div className="h-[3px] w-2/3 rounded bg-gray-200" />
          </div>
          <span className="rounded-sm bg-red-500 px-1 text-[8px] font-bold leading-[13px] text-white">{shot.ext}</span>
        </motion.div>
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

      <div className="absolute inset-x-6 bottom-8">
        <Button onClick={() => input.current?.click()} className="btn-primary h-11 px-6 font-medium">
          Choose File
        </Button>
        {hint && <div className="mt-4 text-sm text-gray-500">{hint}</div>}
      </div>
    </div>
  );
}

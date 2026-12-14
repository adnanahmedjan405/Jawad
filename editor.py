"""Runs on the GitHub Actions runner, called by bot.mjs (PUBLIC repo = code only).
Reads job.json (media links, brand, hook), downloads + transcribes + edits the video exactly like the
Facebook editor (OCR blur of old text, captions, zoom, colour grade, brand + hook), and writes
edited.mp4 + result.json in the current folder. Nothing sensitive is printed: media links are masked."""
import os, re, sys, json, time, subprocess, textwrap, shutil
import requests

JOB_FILE = sys.argv[1] if len(sys.argv) > 1 else "job.json"

OUT_W = int(os.environ.get("OUT_W", "1080"))
OUT_H = int(os.environ.get("OUT_H", "1920"))
MAX_SEC = int(os.environ.get("MAX_SEC", "180"))
WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "small")
SPEED = float(os.environ.get("SPEED", "1.08"))
ZOOM_START = float(os.environ.get("ZOOM_START", "1.05"))
ZOOM_MAX_EXTRA = float(os.environ.get("ZOOM_MAX_EXTRA", "0.09"))
SUPERSAMPLE = float(os.environ.get("SUPERSAMPLE", "1.2"))
X264_PRESET = os.environ.get("X264_PRESET", "superfast")
X264_CRF = os.environ.get("X264_CRF", "22")
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"

# ---- purani caption/text ko OCR se dhoondh kar blur karna ----
OCR_BLUR = os.environ.get("OCR_BLUR", "1") != "0"                 # "0" karne se band
OCR_MAX_FPS = float(os.environ.get("OCR_MAX_FPS", "2"))           # ek second mein kitne frames check hon (max)
OCR_MAX_FRAMES = int(os.environ.get("OCR_MAX_FRAMES", "240"))     # lambi video mein kul frames ki had (speed ke liye)
OCR_SIDE = int(os.environ.get("OCR_SIDE", "720"))                 # OCR ke liye frame ka chhota side
OCR_MAX_REGIONS = int(os.environ.get("OCR_MAX_REGIONS", "12"))    # ek video mein max blur dabbe
OCR_MIN_HITS = int(os.environ.get("OCR_MIN_HITS", "2"))           # kam se kam itne frames mein dikhe tab blur
OCR_MIN_CONF = float(os.environ.get("OCR_MIN_CONF", "0.65"))      # is se kam yaqeen wala text blur nahi hoga
OCR_MIN_CHARS = int(os.environ.get("OCR_MIN_CHARS", "2"))         # kam az kam itne huroof/ginti padhe jayen
OCR_MAX_AREA = float(os.environ.get("OCR_MAX_AREA", "0.30"))      # frame ka itne hisse se bara box blur nahi hoga

result = {"ok": False, "transcript": "", "stage": "", "error": "", "edit_mode": "", "ocr_regions": 0}
SECRETS = []


def clean(s):
    s = str(s)
    for v in SECRETS:
        if v:
            s = s.replace(v, "***")
    return s


def run(cmd):
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError((p.stderr or "")[-400:])
    return p.stdout


def download(url, path, tries=2):
    last = ""
    for _ in range(tries):
        try:
            with requests.get(url, stream=True, timeout=60,
                              headers={"User-Agent": UA, "Referer": "https://www.tikwm.com/"}) as r:
                r.raise_for_status()
                with open(path, "wb") as f:
                    for chunk in r.iter_content(1 << 20):
                        f.write(chunk)
            if os.path.getsize(path) > 10000:
                return
            last = "downloaded file is too small"
        except Exception as e:
            last = clean(e)
        time.sleep(3)
    raise RuntimeError("download failed: " + last[:200])


def transcribe(src):
    """English transcript + word timings (spoken language translated to English). Never fails the job."""
    text, words = "", []
    try:
        run(["ffmpeg", "-y", "-i", src, "-vn", "-ac", "1", "-ar", "16000", "-t", "200", "audio.wav"])
        from faster_whisper import WhisperModel
        model = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8", cpu_threads=os.cpu_count() or 2)
        try:
            segs, _ = model.transcribe("audio.wav", task="translate", beam_size=1, vad_filter=True, word_timestamps=True)
            parts = []
            for s in segs:
                parts.append(s.text.strip())
                for w in (s.words or []):
                    t = (w.word or "").strip()
                    if t and w.end > w.start:
                        words.append((t, float(w.start), float(w.end)))
            text = " ".join(parts).strip()
        except Exception as e:
            print("word timing skipped:", clean(e)[:120])
            segs, _ = model.transcribe("audio.wav", task="translate", beam_size=1, vad_filter=True)
            text = " ".join(s.text.strip() for s in segs).strip()
            words = []
    except Exception as e:
        print("transcript skipped:", clean(e)[:150])
    return text[:1500], words


# ---------- pro edit helpers ----------
def probe_duration(path):
    try:
        return float(run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]).strip())
    except Exception:
        return 30.0


def probe_dims(path):
    try:
        w, h = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                    "-of", "csv=s=x:p=0", path]).strip().split("x")
        return int(w), int(h)
    except Exception:
        return 0, 0


def has_audio(path):
    try:
        return "audio" in run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=codec_type",
                               "-of", "csv=p=0", path])
    except Exception:
        return False


def video_stats(src):
    """Average brightness / colour strength of the clip (first 30s) -> used to pick the grade."""
    try:
        run(["ffmpeg", "-y", "-v", "error", "-t", "30", "-i", src, "-vf",
             "fps=2,scale=160:-2,signalstats,metadata=mode=print:file=stats.txt", "-an", "-f", "null", "-"])
        y, s = [], []
        for line in open("stats.txt", encoding="utf-8", errors="ignore"):
            if "YAVG=" in line: y.append(float(line.split("=")[1]))
            elif "SATAVG=" in line: s.append(float(line.split("=")[1]))
        return (sum(y) / len(y) if y else 110.0), (sum(s) / len(s) if s else 40.0)
    except Exception as e:
        print("stats skipped:", clean(e)[:100])
        return 110.0, 40.0


# ---------- OCR: video mein pehle se maujood text dhoondhna ----------
def _parse_box(item):
    """RapidOCR ka result alag shakl mein aa sakta hai; 4 points (x,y) wapis karta hai ya None."""
    import numpy as np
    for cand in (item, item[0] if isinstance(item, (list, tuple)) and len(item) else None):
        if cand is None:
            continue
        try:
            a = np.array(cand, dtype=float)
            if a.shape == (4, 2):
                return a
        except Exception:
            pass
    return None


def _iou(a, b):
    ix0, iy0 = max(a[0], b[0]), max(a[1], b[1])
    ix1, iy1 = min(a[2], b[2]), min(a[3], b[3])
    iw, ih = ix1 - ix0, iy1 - iy0
    if iw <= 0 or ih <= 0:
        return 0.0
    inter = iw * ih
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


def find_text_regions(src):
    """Sirf asli parha jane wala text dhoondhta hai (detect + recognize), aur sirf utni der jitni der wo screen par ho.
    Return: [(x, y, w, h, start_sec, end_sec), ...] source video ke pixels aur source ke waqt mein."""
    t_begin = time.time()
    sw, sh = probe_dims(src)
    if not sw or not sh:
        return []
    from rapidocr_onnxruntime import RapidOCR
    dur = min(probe_duration(src), MAX_SEC * SPEED + 1.0)     # jitni video final mein jati hai bas utni
    fps = max(0.3, min(OCR_MAX_FPS, OCR_MAX_FRAMES / max(dur, 1.0)))
    step = 1.0 / fps
    k = min(1.0, OCR_SIDE / float(min(sw, sh)))
    fw, fh = max(32, int(sw * k) // 2 * 2), max(32, int(sh * k) // 2 * 2)
    sx, sy = sw / float(fw), sh / float(fh)

    shutil.rmtree("ocr_frames", ignore_errors=True)
    os.makedirs("ocr_frames")
    run(["ffmpeg", "-y", "-v", "error", "-t", "%.2f" % dur, "-i", src,
         "-vf", "fps=%.4f,scale=%d:%d" % (fps, fw, fh), "-q:v", "4", "ocr_frames/f_%05d.jpg"])
    files = sorted(os.listdir("ocr_frames"))

    engine = RapidOCR()
    tracks = []                      # har track = ek jagah ka text jo kuch der tak screen par raha
    gap = step * 1.6                 # sirf 1 frame miss hone tak track jari rehta hai
    n_raw = 0
    for idx, name in enumerate(files):
        t = idx * step
        try:
            res, _ = engine(os.path.join("ocr_frames", name), use_det=True, use_cls=False, use_rec=True)
        except Exception as e:
            print("ocr frame skipped:", clean(e)[:100])
            continue
        for item in (res or []):
            try:
                text, score = str(item[1]), float(item[2])
            except Exception:
                continue
            if score < OCR_MIN_CONF:                         # pakka text nahi = chhor do
                continue
            if sum(1 for ch in text if ch.isalnum()) < OCR_MIN_CHARS:   # 1 harf / nishan = shor
                continue
            pts = _parse_box(item[0])
            if pts is None:
                continue
            x0, y0 = pts[:, 0].min() * sx, pts[:, 1].min() * sy
            x1, y1 = pts[:, 0].max() * sx, pts[:, 1].max() * sy
            bw, bh = x1 - x0, y1 - y0
            if bh < 8 * sy or bw < 8 * sx:                    # bohat chhota = shor
                continue
            if bw * bh > OCR_MAX_AREA * sw * sh:              # bohat bara dabba = ghalat detection
                continue
            n_raw += 1
            px, py = 0.12 * bh + 3, 0.10 * bh + 2             # text ke bilkul qareeb, bara dabba nahi
            box = (max(0, x0 - px), max(0, y0 - py), min(sw, x1 + px), min(sh, y1 + py))
            best, best_iou = None, 0.35
            for tr in tracks:
                if tr["t1"] >= t or tr["t1"] < t - gap:
                    continue
                v = _iou(box, (tr["x0"], tr["y0"], tr["x1"], tr["y1"]))
                if v >= best_iou:
                    best, best_iou = tr, v
            if best:
                best.update(x0=min(best["x0"], box[0]), y0=min(best["y0"], box[1]),
                            x1=max(best["x1"], box[2]), y1=max(best["y1"], box[3]), t1=t, hits=best["hits"] + 1)
            else:
                tracks.append({"x0": box[0], "y0": box[1], "x1": box[2], "y1": box[3], "t0": t, "t1": t, "hits": 1})
    shutil.rmtree("ocr_frames", ignore_errors=True)

    even = lambda v: int(v) // 2 * 2
    regions = []
    for tr in tracks:
        if tr["hits"] < OCR_MIN_HITS:                         # 1 frame ka chamakta shor = blur nahi
            continue
        x0, y0 = even(max(0, tr["x0"])), even(max(0, tr["y0"]))
        x1, y1 = min(sw, even(tr["x1"]) + 2), min(sh, even(tr["y1"]) + 2)
        w, h = even(x1 - x0), even(y1 - y0)
        if w < 8 or h < 8:
            continue
        a = max(0.0, tr["t0"] - step * 0.5)                   # text aane se zara pehle
        b = tr["t1"] + step * 0.5                             # text jaane ke fauran baad band
        regions.append((x0, y0, w, h, a, b))
    if len(regions) > OCR_MAX_REGIONS:
        print("ocr: %d regions found, keeping the %d biggest" % (len(regions), OCR_MAX_REGIONS))
        regions.sort(key=lambda r: (r[5] - r[4]) * r[2] * r[3], reverse=True)
        regions = regions[:OCR_MAX_REGIONS]
    regions.sort(key=lambda r: r[4])
    print("ocr: %d frames checked (%.2f fps), %d text hits, %d blur regions, %.1fs"
          % (len(files), fps, n_raw, len(regions), time.time() - t_begin))
    return regions


def blur_chain(regions):
    """Source video par sirf text wale dabbon par blur. Return (filter_text, output_label)."""
    parts, cur = [], "0:v"
    for i, (x, y, w, h, a, b) in enumerate(regions):
        r = max(1, min(18, min(w, h) // 5))
        parts.append("[%s]split=2[m%d][c%d];[c%d]crop=%d:%d:%d:%d,boxblur=%d:4[k%d];"
                     "[m%d][k%d]overlay=%d:%d:enable='between(t,%.2f,%.2f)'[s%d]"
                     % (cur, i, i, i, w, h, x, y, r, i, i, i, x, y, a, b, i))
        cur = "s%d" % i
    return ";".join(parts), cur


LOOKS = {
    "warm": ("food cook recipe eat delicious kitchen tea coffee family mother father baby child love wedding beauty makeup "
             "dress fashion sunset village home dinner lunch breakfast mom kids marriage gift"),
    "cool": ("tech phone car truck drive speed city night game gaming robot computer ai news rain snow winter ice water "
             "ocean sea space science internet money business"),
    "vivid": ("nature animal cat dog bird travel mountain beach flower garden sport football cricket match run fitness "
              "workout dance music party comedy funny joke fun trip holiday river"),
    "cine": ("politic minister government speech leader election war army police crime court drama story movie film "
             "emotional sad cry death rally parliament protest law judge vote prime president party"),
}
LOOK_FILTER = {
    "warm":  "lutyuv=u='val-4':v='val+4'",
    "cool":  "lutyuv=u='val+4':v='val-3'",
    "vivid": "",
    "cine":  "lutyuv=u='val+4':v='val+3'",
    "clean": "",
}


def choose_look(text):
    t = " " + re.sub(r"[^a-z ]", " ", text.lower()) + " "
    best, score = "clean", 0
    for name, kws in LOOKS.items():
        n = sum(1 for k in kws.split() if (" " + k) in t)
        if n > score:
            best, score = name, n
    return best


def grade_chain(yavg, satavg, look):
    br = 0.0; gm = 1.0
    if yavg < 80: br, gm = 0.07, 1.15
    elif yavg < 105: br, gm = 0.03, 1.07
    elif yavg > 175: br, gm = -0.04, 0.97
    sat = 1.35 if satavg < 20 else (1.22 if satavg < 35 else 1.12)
    con = 1.06
    if look == "vivid": sat *= 1.10; con = 1.09
    if look == "cine": con = 1.10; sat *= 0.97
    parts = ["eq=contrast=%.2f:saturation=%.2f:brightness=%.2f:gamma=%.2f" % (con, sat, br, gm)]
    if LOOK_FILTER[look]: parts.append(LOOK_FILTER[look])
    parts.append("unsharp=3:3:0.6:3:3:0.0")
    parts.append("vignette=PI/3.6")
    return ",".join(parts)


def ass_time(t):
    cs = int(round(max(t, 0) * 100))
    h, cs = divmod(cs, 360000); m, cs = divmod(cs, 6000); s, cs = divmod(cs, 100)
    return "%d:%02d:%02d.%02d" % (h, m, s, cs)


def ass_clean(s):
    s = re.sub(r"[\U00010000-\U0010FFFF\u2600-\u27BF\uFE0F\u200d]", "", str(s))
    return re.sub(r"[{}\\]", "", s).replace("\n", " ").strip()


def pick_font():
    try:
        fams = run(["fc-list", ":", "family"]).lower()
    except Exception:
        fams = ""
    for f in ("Montserrat", "Inter", "DejaVu Sans"):
        if f.lower() in fams:
            return f
    return "DejaVu Sans"


def make_chunks(words):
    chunks, cur = [], []
    for w in words:
        if cur:
            gap = w[1] - cur[-1][2]
            chars = sum(len(x[0]) + 1 for x in cur) + len(w[0])
            last = cur[-1][0][-1:]
            if gap > 0.7 or len(cur) >= 4 or chars > 26 or last in ".?!" or (last in ",;:" and len(cur) >= 2):
                chunks.append(cur); cur = []
        cur.append(w)
    if cur:
        chunks.append(cur)
    return chunks


def build_ass(words, brand, hook, out_dur, path="cap.ass"):
    sc = OUT_W / 1080.0
    font = pick_font()
    px = lambda v: int(round(v * sc))
    lines = [
        "[Script Info]", "ScriptType: v4.00+", "PlayResX: %d" % OUT_W, "PlayResY: %d" % OUT_H, "WrapStyle: 0",
        "ScaledBorderAndShadow: yes", "", "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, "
        "StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        "Style: Cap,%s,%d,&H00FFFFFF,&H00FFFFFF,&H00000000,&H64000000,-1,0,0,0,100,100,0,0,1,%d,%d,2,%d,%d,%d,1"
        % (font, px(78), px(7), px(3), px(90), px(90), px(560)),
        "Style: Hook,%s,%d,&H00FFFFFF,&H00FFFFFF,&H78000000,&H78000000,-1,0,0,0,100,100,0,0,3,%d,0,8,%d,%d,%d,1"
        % (font, px(56), px(20), px(90), px(90), px(300)),
        "Style: Brand,%s,%d,&H80FFFFFF,&H80FFFFFF,&H80000000,&H00000000,-1,0,0,0,100,100,0,0,1,%d,0,9,%d,%d,%d,1"
        % (font, px(34), px(2), px(40), px(40), px(120)),
        "", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    b = ass_clean(brand)
    if b:
        lines.append("Dialogue: 0,%s,%s,Brand,,0,0,0,,%s" % (ass_time(0), ass_time(out_dur + 1), b))
    h = ass_clean(hook)
    if h:
        wrapped = "\\N".join(textwrap.wrap(h[:90], 24))
        lines.append("Dialogue: 1,%s,%s,Hook,,0,0,0,,{\\fad(220,260)}%s" % (ass_time(0.15), ass_time(3.4), wrapped))
    prev_end = 0.0
    chunks = make_chunks([(ass_clean(t), s / SPEED, e / SPEED) for t, s, e in words if ass_clean(t)])
    for ci, ch in enumerate(chunks):
        nxt = chunks[ci + 1][0][1] if ci + 1 < len(chunks) else None
        for i, w in enumerate(ch):
            st = max(w[1], prev_end)
            en = ch[i + 1][1] if i + 1 < len(ch) else w[2] + 0.2
            if nxt is not None:
                en = min(en, nxt)
            en = max(en, st + 0.06)
            if st >= out_dur:
                continue
            txt = " ".join(("{\\c&H00E5FF&}%s{\\c}" % x[0].upper()) if j == i else x[0].upper() for j, x in enumerate(ch))
            lines.append("Dialogue: 0,%s,%s,Cap,,0,0,0,,%s" % (ass_time(st), ass_time(en), txt))
            prev_end = en
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    return len([l for l in lines if l.startswith("Dialogue") and ",Cap," in l])


def edit_pro(src, dst, brand, hook, words, transcript, regions=None):
    in_dur = probe_duration(src)
    out_dur = min(in_dur / SPEED, float(MAX_SEC))
    yavg, satavg = video_stats(src)
    look = choose_look(" ".join([hook, transcript, brand]))
    n_cap = build_ass(words, brand, hook, out_dur)

    sw, sh = probe_dims(src)
    portrait = sh > 0 and abs((sw / sh) - (OUT_W / OUT_H)) < 0.03
    print("pro edit | speed %.2f | look %s | brightness %.0f sat %.0f | captions %d | blur regions %d | %s"
          % (SPEED, look, yavg, satavg, n_cap, len(regions or []), "portrait fast path" if portrait else "blur background"))

    even = lambda v: int(v) // 2 * 2
    SW, SH = even(OUT_W * SUPERSAMPLE), even(OUT_H * SUPERSAMPLE)
    extra = min(ZOOM_MAX_EXTRA, max(0.03, 0.003 * out_dur))
    Z = "(%.4f+%.4f*min(t/%.2f,1))" % (ZOOM_START, extra, max(out_dur, 1.0))

    # purana text blur (sirf source ke dabbon par, aap ki edit se PEHLE). Regions na hon to kuch nahi badalta.
    pre, lbl = "", "0:v"
    if regions:
        pre, lbl = blur_chain(regions)
        pre += ";"

    if portrait:
        base = (f"[{lbl}]setpts=PTS/{SPEED},fps=30,"
                f"scale={OUT_W}:{OUT_H}:force_original_aspect_ratio=increase,crop={OUT_W}:{OUT_H},")
    else:
        base = (f"[{lbl}]setpts=PTS/{SPEED},fps=30,split=2[a][b];"
                f"[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=8:2,"
                f"eq=brightness=-0.08,scale={OUT_W}:{OUT_H}[bg];"
                f"[b]scale={OUT_W}:{OUT_H}:force_original_aspect_ratio=decrease[fg];"
                f"[bg][fg]overlay=(W-w)/2:(H-h)/2,")
    fc = (pre + base +
          f"scale={SW}:{SH}:flags=bicubic,"
          f"scale=w='2*trunc(iw*{Z}/2)':h='2*trunc(ih*{Z}/2)':eval=frame:flags=bicubic,"
          f"crop={SW}:{SH},"
          f"scale={OUT_W}:{OUT_H}:flags=lanczos,"
          f"{grade_chain(yavg, satavg, look)},"
          f"subtitles=cap.ass[v]")
    cmd = ["ffmpeg", "-y", "-i", src, "-filter_complex", fc, "-map", "[v]"]
    if has_audio(src):
        af = f"atempo={SPEED},highpass=f=70,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=44100"
        cmd += ["-map", "0:a:0", "-af", af, "-c:a", "aac", "-b:a", "160k", "-ac", "2"]
    cmd += ["-t", "%.2f" % out_dur, "-c:v", "libx264", "-preset", X264_PRESET, "-crf", X264_CRF, "-pix_fmt", "yuv420p",
            "-r", "30", "-movflags", "+faststart", dst]
    run(cmd)
    return look


def edit_basic(src, dst, brand, hook):
    """Fallback (simple edit) so the job never fails just because the fancy edit did."""
    fc = (f"[0:v]split=2[a][b];"
          f"[a]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=8:2,scale={OUT_W}:{OUT_H}[bg];"
          f"[b]scale={OUT_W}:{OUT_H}:force_original_aspect_ratio=decrease[fg];"
          f"[bg][fg]overlay=(W-w)/2:(H-h)/2[v]")
    run(["ffmpeg", "-y", "-i", src, "-filter_complex", fc, "-map", "[v]", "-map", "0:a?", "-t", str(MAX_SEC),
         "-c:v", "libx264", "-preset", "superfast", "-crf", "23", "-pix_fmt", "yuv420p", "-r", "30",
         "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", dst])


# ---------- main job ----------
stage = "job"
try:
    with open(JOB_FILE, encoding="utf-8") as f:
        job = json.load(f)
    urls = [str(u) for u in job.get("media_urls", []) if u]
    if not urls:
        raise RuntimeError("no media link in job")
    SECRETS = list(urls)
    for v in SECRETS:
        if "\n" not in v and "\r" not in v:
            print("::add-mask::" + v)
    brand = str(job.get("brand", "")).strip()
    hook = str(job.get("hook", "")).strip()

    stage = "download"
    got, last = False, ""
    for u in urls:
        try:
            download(u, "source.mp4")
            got = True
            break
        except Exception as e:
            last = clean(e)
    if not got:
        raise RuntimeError(last[:200] or "download failed")

    stage = "transcript"
    result["transcript"], words = transcribe("source.mp4")

    stage = "ocr"
    regions = []
    if OCR_BLUR:
        try:
            regions = find_text_regions("source.mp4")
        except Exception as e:
            print("ocr skipped:", clean(e)[:200])
            regions = []
    result["ocr_regions"] = len(regions)

    stage = "edit"
    try:
        result["edit_mode"] = "pro:" + edit_pro("source.mp4", "edited.mp4", brand, hook, words, result["transcript"], regions)
    except Exception as e:
        print("pro edit failed:", clean(e)[-250:])
        done = False
        if regions:    # shayad blur wali filter ka masla ho: blur ke baghair wahi pro edit dobara
            try:
                result["edit_mode"] = "pro-noblur:" + edit_pro("source.mp4", "edited.mp4", brand, hook, words,
                                                               result["transcript"], [])
                done = True
            except Exception as e2:
                print("pro edit (no blur) failed:", clean(e2)[-250:])
        if not done:
            edit_basic("source.mp4", "edited.mp4", brand, hook)
            result["edit_mode"] = "basic"

    stage = "check"
    if not os.path.exists("edited.mp4") or os.path.getsize("edited.mp4") < 10000:
        raise RuntimeError("edited file missing or too small")
    result.update(ok=True, stage="done")
except Exception as e:
    result.update(ok=False, stage=stage, error=clean(e)[:300])
    print("FAILED at", stage)
finally:
    with open("result.json", "w", encoding="utf-8") as f:
        json.dump(result, f)

sys.exit(0 if result["ok"] else 1)

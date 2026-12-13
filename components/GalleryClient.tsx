"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useDisplayName, toDisplayName } from "@/lib/useUser";
import GalleryImport from "@/components/GalleryImport";

interface Photo {
  id: string;
  day: string;
  path: string;
  created_by: string | null;
}

const MIN_YEAR = 2026;
const MIN_MONTH = 6; // 2026년 6월부터
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
const BUCKET = "gallery";
const VIDEO_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4v: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
};
const IMAGE_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
};

function isVideo(path: string) {
  return /\.(mp4|mov|m4v|webm|ogv)$/i.test(path);
}

const URL_TTL = 3600;
type UrlCache = Map<string, { url: string; expires: number }>;
const NO_PHOTOS: Photo[] = [];

function useGalleryUrls(paths: string[], cache: UrlCache) {
  const [urls, setUrls] = useState<Record<string, string>>({});

  useEffect(() => {
    let active = true;
    const now = Date.now();
    const available: Record<string, string> = {};
    const missing = paths.filter((path) => {
      const entry = cache.get(path);
      if (!entry || entry.expires <= now) return true;
      available[path] = entry.url;
      return false;
    });
    setUrls(available);

    if (missing.length) {
      void createClient().storage.from(BUCKET)
        .createSignedUrls(missing, URL_TTL)
        .then(({ data }) => {
          for (const entry of data ?? []) {
            if (!entry.path || !entry.signedUrl) continue;
            cache.set(entry.path, {
              url: entry.signedUrl,
              expires: now + (URL_TTL - 60) * 1000,
            });
            available[entry.path] = entry.signedUrl;
          }
          if (active) setUrls({ ...available });
        });
    }

    return () => { active = false; };
  }, [paths, cache]);

  return urls;
}

function fileFormat(file: File) {
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  const type = file.type || VIDEO_TYPES[extension] || IMAGE_TYPES[extension];
  if (type?.startsWith("image/") && /^[a-z0-9]+$/.test(extension) && !isVideo(file.name)) {
    return { type, extension };
  }
  const canonicalExtension = Object.keys({ ...VIDEO_TYPES, ...IMAGE_TYPES }).find(
    (ext) => (VIDEO_TYPES[ext] ?? IMAGE_TYPES[ext]) === type
  );
  if (!type || !canonicalExtension) return null;

  const originalType = VIDEO_TYPES[extension] ?? IMAGE_TYPES[extension];
  return { type, extension: originalType === type ? extension : canonicalExtension };
}

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

function initialMonth() {
  const n = new Date();
  let y = n.getFullYear();
  let m = n.getMonth() + 1;
  if (y < MIN_YEAR || (y === MIN_YEAR && m < MIN_MONTH)) {
    y = MIN_YEAR;
    m = MIN_MONTH;
  }
  return { y, m };
}

export default function GalleryClient({
  lockMonth = false,
}: {
  lockMonth?: boolean;
}) {
  const [year, setYear] = useState(() => initialMonth().y);
  const [month, setMonth] = useState(() => initialMonth().m);
  const [photosByDay, setPhotosByDay] = useState<Record<string, Photo[]>>({});
  const [captions, setCaptions] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const me = useDisplayName();
  const urlCache = useRef<UrlCache>(new Map()).current;
  const requestId = useRef(0);
  const activeMonth = useRef<string | null>(null);

  const range = useMemo(() => {
    const last = new Date(year, month, 0).getDate();
    return { start: ymd(year, month, 1), end: ymd(year, month, last), last };
  }, [year, month]);

  const load = useCallback(async () => {
    if (activeMonth.current !== range.start) return;
    const request = ++requestId.current;
    setLoading(true);
    const supabase = createClient();
    const [{ data: photos }, { data: days }] = await Promise.all([
      supabase
        .from("gallery_photos")
        .select("id, day, path, created_by")
        .gte("day", range.start)
        .lte("day", range.end)
        .order("created_at", { ascending: true }),
      supabase
        .from("gallery_days")
        .select("day, caption")
        .gte("day", range.start)
        .lte("day", range.end),
    ]);

    if (request !== requestId.current) return;

    const grouped: Record<string, Photo[]> = {};
    for (const photo of photos ?? []) {
      (grouped[photo.day] ??= []).push(photo);
    }
    const caps: Record<string, string> = {};
    for (const d of days ?? []) caps[d.day] = d.caption ?? "";

    setPhotosByDay(grouped);
    setCaptions(caps);
    setLoading(false);
  }, [range.start, range.end]);

  useEffect(() => {
    activeMonth.current = range.start;
    load();
    const supabase = createClient();
    const channel = supabase
      .channel("gallery")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "gallery_photos" },
        () => load()
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "gallery_days" },
        () => load()
      )
      .subscribe();
    return () => {
      activeMonth.current = null;
      requestId.current++;
      supabase.removeChannel(channel);
    };
  }, [load, range.start]);

  const previewPaths = useMemo(() => Object.entries(photosByDay)
    .filter(([day]) => day >= range.start && day <= range.end)
    .map(([, [preview]]) => preview.path)
    .filter((path) => !isVideo(path)), [photosByDay, range.start, range.end]);
  const previewUrls = useGalleryUrls(previewPaths, urlCache);

  const atMin = year === MIN_YEAR && month === MIN_MONTH;
  function prev() {
    if (atMin) return;
    if (month === 1) {
      setYear((y) => y - 1);
      setMonth(12);
    } else setMonth((m) => m - 1);
  }
  function next() {
    if (month === 12) {
      setYear((y) => y + 1);
      setMonth(1);
    } else setMonth((m) => m + 1);
  }

  // calendar grid (leading blanks for first weekday)
  const firstWeekday = new Date(year, month - 1, 1).getDay();
  const cells: (number | null)[] = [
    ...Array(firstWeekday).fill(null),
    ...Array.from({ length: range.last }, (_, i) => i + 1),
  ];

  const todayStr = (() => {
    const t = new Date();
    return ymd(t.getFullYear(), t.getMonth() + 1, t.getDate());
  })();

  return (
    <div>
      {/* month switcher */}
      {lockMonth ? (
        <p className="mb-4 font-display text-2xl text-ink">
          {year}.{pad(month)}
        </p>
      ) : (
        <div className="mb-4 flex items-center justify-between">
          <button
            onClick={prev}
            disabled={atMin}
            className="rounded-full border-2 border-ink px-3 py-1 font-mono text-sm transition hover:bg-ink hover:text-bone-card disabled:cursor-not-allowed disabled:opacity-25"
          >
            ←
          </button>
          <p className="font-display text-2xl text-ink">
            {year}.{pad(month)}
          </p>
          <button
            onClick={next}
            className="rounded-full border-2 border-ink px-3 py-1 font-mono text-sm transition hover:bg-ink hover:text-bone-card"
          >
            →
          </button>
        </div>
      )}

      <div className="mb-1 grid grid-cols-7 gap-1.5">
        {WEEKDAYS.map((w) => (
          <div key={w} className="tag py-1 text-center">
            {w}
          </div>
        ))}
      </div>

      <div className="grid grid-cols-7 gap-1.5">
        {cells.map((d, i) => {
          if (d === null) return <div key={`b${i}`} />;
          const key = ymd(year, month, d);
          const photos = photosByDay[key] ?? [];
          const preview = photos[0];
          const hasCaption = !!captions[key];
          const isToday = key === todayStr;
          return (
            <button
              key={key}
              onClick={() => setSelected(key)}
              className={`card flex aspect-square flex-col overflow-hidden p-1.5 text-left transition-all duration-150 hover:-translate-y-0.5 hover:shadow-hard-lg ${
                isToday ? "ring-2 ring-mint ring-offset-2 ring-offset-bone" : ""
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs text-ink-soft">{d}</span>
                {photos.length > 0 && (
                  <span className="rounded-full bg-mint px-1.5 font-mono text-[10px] text-bone-card">
                    {photos.length}
                  </span>
                )}
              </div>
              {preview ? (
                <div className="mt-1 flex flex-1 overflow-hidden rounded-sm bg-ink/5">
                  {isVideo(preview.path) ? (
                    <span className="flex h-full w-full items-center justify-center text-ink" aria-label="영상">▶</span>
                  ) : previewUrls[preview.path] && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={previewUrls[preview.path]}
                      alt=""
                      loading="lazy"
                      decoding="async"
                      className="h-full w-full object-cover"
                    />
                  )}
                </div>
              ) : (
                hasCaption && (
                  <span className="mt-auto font-mono text-[10px] text-ink-faint">
                    ✎
                  </span>
                )
              )}
            </button>
          );
        })}
      </div>

      {loading && (
        <p className="mt-4 text-center font-mono text-sm text-ink-faint">
          loading…
        </p>
      )}

      {!lockMonth && <GalleryImport me={me} onChanged={load} />}

      {selected && (
        <DayModal
          key={selected}
          day={selected}
          me={me}
          photos={photosByDay[selected] ?? NO_PHOTOS}
          urlCache={urlCache}
          caption={captions[selected] ?? ""}
          onClose={() => setSelected(null)}
          onChanged={load}
        />
      )}
    </div>
  );
}

function DayModal({
  day,
  me,
  photos,
  urlCache,
  caption,
  onClose,
  onChanged,
}: {
  day: string;
  me: string;
  photos: Photo[];
  urlCache: UrlCache;
  caption: string;
  onClose: () => void;
  onChanged: () => Promise<void> | void;
}) {
  const paths = useMemo(() => photos.map((photo) => photo.path), [photos]);
  const urls = useGalleryUrls(paths, urlCache);
  const [draft, setDraft] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadErrors, setUploadErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  const [y, m, d] = day.split("-").map(Number);
  const weekday = WEEKDAYS[new Date(y, m - 1, d).getDay()];

  async function saveCaption() {
    if (draft === null) return;
    setSaving(true);
    const supabase = createClient();
    await supabase.from("gallery_days").upsert(
      { day, caption: draft.trim() || null, created_by: me, updated_at: new Date().toISOString() },
      { onConflict: "day" }
    );
    setSaving(false);
    await onChanged();
  }

  async function upload(files: File[]) {
    if (!files.length) return;
    setUploading(true);
    setUploadErrors([]);
    const supabase = createClient();
    const errors: string[] = [];
    try {
      for (const file of files) {
        const format = fileFormat(file);
        if (!format) {
          errors.push(`${file.name} — 지원되지 않는 형식이에요.`);
          continue;
        }
        const path = `${day}/${crypto.randomUUID()}.${format.extension}`;
        const { error: uploadError } = await supabase.storage
          .from(BUCKET)
          .upload(path, file, { contentType: format.type });
        if (uploadError) {
          errors.push(`${file.name} — ${uploadError.message}`);
          continue;
        }

        const { error: insertError } = await supabase
          .from("gallery_photos")
          .insert({ day, path, created_by: me });
        if (insertError) {
          const { error: cleanupError } = await supabase.storage.from(BUCKET).remove([path]);
          errors.push(`${file.name} — ${insertError.message}`);
          if (cleanupError) errors.push(`${file.name} — 임시 파일 정리에 실패했어요.`);
        }
      }
      await onChanged();
    } catch {
      errors.push("연결이 끊겼어요. 갤러리에 올라간 파일을 확인한 뒤 다시 시도해 주세요.");
    } finally {
      setUploadErrors(errors);
      setUploading(false);
    }
  }

  async function removePhoto(p: Photo) {
    const supabase = createClient();
    await supabase.storage.from(BUCKET).remove([p.path]);
    await supabase.from("gallery_photos").delete().eq("id", p.id);
    await onChanged();
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-ink/40 p-4 backdrop-blur-sm sm:p-8"
      onClick={onClose}
    >
      <div
        className="card my-auto w-full max-w-2xl animate-fade-up p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-start justify-between">
          <div>
            <p className="tag">
              {y}.{pad(m)}.{pad(d)} · {weekday}
            </p>
            <h2 className="font-display text-3xl text-ink">
              {pad(m)}월 {d}일
            </h2>
          </div>
          <button
            onClick={onClose}
            className="rounded-full border-2 border-ink px-2.5 py-0.5 font-mono text-sm transition hover:bg-ink hover:text-bone-card"
          >
            ✕
          </button>
        </div>

        {/* caption */}
        <textarea
          value={draft ?? caption}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={saveCaption}
          placeholder="이 날 뭐했지…"
          rows={2}
          className="w-full resize-none rounded-xl border-2 border-ink bg-bone-soft px-3 py-2 text-ink outline-none transition placeholder:text-ink-faint focus:bg-bone-card focus:shadow-hard-mint"
        />
        <p className="mb-4 mt-1 h-4 font-mono text-xs text-ink-faint">
          {saving ? "저장 중…" : ""}
        </p>

        {/* photos */}
        {photos.length > 0 && (
          <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {photos.map((p) => (
              <div
                key={p.id}
                className="group relative aspect-square overflow-hidden rounded-xl border-2 border-ink bg-ink/5"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {urls[p.path] && (isVideo(p.path) ? (
                  <video
                    src={urls[p.path]}
                    controls
                    playsInline
                    preload="none"
                    aria-label={`${day} 영상`}
                    className="h-full w-full bg-black object-contain"
                  />
                ) : (
                  <img
                    src={urls[p.path]}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    className="h-full w-full object-cover"
                  />
                ))}
                <button
                  onClick={() => removePhoto(p)}
                  aria-label="갤러리 파일 삭제"
                  className={`absolute right-1.5 top-1.5 rounded-full border-2 border-ink bg-bone-card px-1.5 font-mono text-xs ${isVideo(p.path) ? "" : "sm:opacity-0 sm:transition sm:group-hover:opacity-100 sm:focus:opacity-100"}`}
                >
                  ✕
                </button>
                {p.created_by && !isVideo(p.path) && (
                  <span className="absolute bottom-1 left-1 rounded-full bg-ink/70 px-1.5 font-mono text-[10px] text-bone-card">
                    {toDisplayName(p.created_by)}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}

        {/* upload */}
        <label className="flex cursor-pointer items-center justify-center rounded-xl border-2 border-dashed border-ink/40 px-4 py-6 font-mono text-sm text-ink-soft transition hover:border-ink hover:text-ink">
          {uploading ? "올리는 중…" : "+ 사진·영상 추가 (여러 파일 가능)"}
          <input
            type="file"
            accept="image/*,.mp4,.mov,.m4v,.webm,.ogv"
            multiple
            className="hidden"
            disabled={uploading}
            onChange={(e) => {
              const files = Array.from(e.currentTarget.files ?? []);
              e.currentTarget.value = "";
              void upload(files);
            }}
          />
        </label>
        {uploadErrors.length > 0 && (
          <ul role="alert" className="mt-2 space-y-1 break-words text-sm text-ink">
            {uploadErrors.map((error, index) => <li key={index}>{error}</li>)}
          </ul>
        )}
      </div>
    </div>
  );
}

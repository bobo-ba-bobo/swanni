"use client";

import { useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";

const bucket = "gallery";
const accepted = new Set(["jpg", "jpeg", "png", "webp", "gif", "avif", "mp4", "mov", "m4v", "webm", "ogv"]);

function getDay(file: File) {
  const day = file.webkitRelativePath.split("/").at(-2);
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < "2026-06-01") return;
  const date = new Date(day);
  if (!Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === day) return day;
}

async function checksum(file: Blob) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function galleryCopy(file: File) {
  if (!/^image\/(jpeg|png)$/.test(file.type) || file.size <= 750_000) return file;
  const image = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 2048 / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
    const resized = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, file.type, 0.88));
    return resized && resized.size < file.size ? resized : file;
  } finally {
    image.close();
  }
}

export default function GalleryImport({ me, onChanged }: { me: string; onChanged: () => Promise<void> }) {
  const input = useRef<HTMLInputElement | null>(null);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("");
  const [errors, setErrors] = useState<string[]>([]);

  async function upload(files: File[]) {
    const groups = new Map<string, File[]>();
    const failures: string[] = [];
    for (const file of files) {
      if (file.name.startsWith(".")) continue;
      const day = getDay(file);
      const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
      if (!day || (file.name !== "caption.txt" && !accepted.has(extension))) {
        failures.push(`${file.name} · 날짜 폴더 또는 파일 형식을 확인해 주세요.`);
        continue;
      }
      groups.set(day, [...(groups.get(day) ?? []), file]);
    }
    const total = Array.from(groups.values()).reduce((count, group) => count + group.length, 0);
    let done = 0;
    let added = 0;
    let existing = 0;
    let captions = 0;
    setRunning(true);
    setErrors([]);
    setStatus(`0 / ${total} 처리 중…`);

    const supabase = createClient();
    const storage = supabase.storage.from(bucket);
    const queue = Array.from(groups);

    async function uploadDay() {
      for (let entry = queue.shift(); entry; entry = queue.shift()) {
        const [day, group] = entry;
        let known: Set<string> | undefined;
        for (const file of group) {
          try {
            if (file.name === "caption.txt") {
              const caption = (await file.text()).trim();
              const previous = await supabase.from("gallery_days").select("caption").eq("day", day).maybeSingle();
              if (previous.error) throw previous.error;
              const old = previous.data?.caption?.trim();
              if (caption && !old?.split("\n").includes(caption)) {
                const result = await supabase.from("gallery_days").upsert({
                  day,
                  caption: [old, caption].filter(Boolean).join("\n"),
                  created_by: me,
                  updated_at: new Date().toISOString(),
                }, { onConflict: "day" });
                if (result.error) throw result.error;
              }
              captions++;
              continue;
            }

            if (!known) {
              const rows = await supabase.from("gallery_photos").select("path").eq("day", day);
              if (rows.error) throw rows.error;
              known = new Set<string>();
              for (const { path } of rows.data) {
                const prior = path.match(/\/import-([a-f0-9]{64})\./);
                if (prior) {
                  known.add(prior[1]);
                } else {
                  const current = await storage.download(path);
                  if (current.data) known.add(await checksum(current.data));
                }
              }
            }

            const hash = await checksum(file);
            if (known.has(hash)) {
              existing++;
              continue;
            }

            const extension = file.name.split(".").pop()!.toLowerCase();
            const path = `${day}/import-${hash}.${extension}`;
            const saved = await storage.upload(path, await galleryCopy(file), {
              contentType: file.type || undefined,
              upsert: true,
            });
            if (saved.error) throw saved.error;

            const key = await checksum(new Blob([path]));
            const id = [key.slice(0, 8), key.slice(8, 12), key.slice(12, 16), key.slice(16, 20), key.slice(20, 32)].join("-");
            const row = await supabase.from("gallery_photos").upsert(
              { id, day, path, created_by: me },
              { onConflict: "id", ignoreDuplicates: true }
            );
            if (row.error) throw row.error;
            known.add(hash);
            added++;
          } catch (error) {
            const message = typeof error === "object" && error && "message" in error ? String(error.message) : "업로드 실패";
            failures.push(`${day} · ${file.name} · ${message}`);
          } finally {
            done++;
            setStatus(`${done} / ${total} 처리 중… (${added}개 업로드)`);
          }
        }
      }
    }

    try {
      await Promise.all([uploadDay(), uploadDay(), uploadDay()]);
      await onChanged();
    } finally {
      setStatus(`완료 · 새 파일 ${added}개 · 기존 파일 ${existing}개 · 일정 기록 ${captions}일 · 실패 ${failures.length}개`);
      setErrors(failures);
      setRunning(false);
    }
  }

  return (
    <details className="mt-5 text-sm text-ink-soft">
      <summary className="cursor-pointer">날짜별 폴더에서 가져오기</summary>
      <div className="mt-2 space-y-2">
        <p>YYYY-MM-DD 형식의 하위 폴더에 사진과 영상을 담아 선택하세요.</p>
        <input
          ref={(element) => {
            input.current = element;
            element?.setAttribute("webkitdirectory", "");
          }}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (files.length) void upload(files);
          }}
        />
        <button
          type="button"
          className="rounded-full border border-ink px-3 py-1 disabled:opacity-50"
          onClick={() => input.current?.click()}
          disabled={running}
        >
          폴더 선택
        </button>
        {status && <p role="status">{status}</p>}
        {errors.length > 0 && (
          <ul role="alert" className="space-y-1 break-all">
            {errors.map((error, index) => <li key={index}>{error}</li>)}
          </ul>
        )}
      </div>
    </details>
  );
}

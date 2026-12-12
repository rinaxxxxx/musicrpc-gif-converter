import express from "express";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const app = express();
app.use(express.json({ limit: "256kb" }));

const PORT = Number(process.env.PORT) || 10000;
const SHARED_SECRET = process.env.CONVERTER_SHARED_SECRET || "";
const WORKER_COMPLETE_URL = process.env.WORKER_COMPLETE_URL || "";

const activeJobs = new Set();

app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true });
});

async function reportResult({ albumKey, status, reason, gifBuffer, meta }) {
  if (!WORKER_COMPLETE_URL) return;

  const headers = {};
  if (SHARED_SECRET) {
    headers.authorization = `Bearer ${SHARED_SECRET}`;
  }

  if (status === "ready" && gifBuffer) {
    const form = new FormData();
    form.append("albumKey", albumKey);
    form.append("status", "ready");
    form.append("fps", String(meta.fps));
    form.append("width", String(meta.width));
    form.append("height", String(meta.height));
    form.append(
      "gif",
      new Blob([gifBuffer], { type: "image/gif" }),
      "artwork.gif"
    );

    await fetch(WORKER_COMPLETE_URL, {
      method: "POST",
      headers,
      body: form,
      signal: AbortSignal.timeout(15000),
    });
    return;
  }

  await fetch(WORKER_COMPLETE_URL, {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      albumKey,
      status: "unavailable",
      reason: reason || "conversion_failed",
    }),
    signal: AbortSignal.timeout(10000),
  });
}

async function renderLightGif(videoUrl, outGifPath) {
  const fps = 24;
  const size = 256;
  const durationSec = 2.8;

  const vf = [
    `fps=${fps}`,
    `scale=${size}:${size}:force_original_aspect_ratio=increase`,
    `crop=${size}:${size}`,
    "split[s0][s1]",
    "[s0]palettegen=stats_mode=diff[p]",
    "[s1][p]paletteuse=dither=bayer:bayer_scale=2",
  ].join(",");

  await execFileAsync(
    "ffmpeg",
    [
      "-y",
      "-t",
      String(durationSec),
      "-i",
      videoUrl,
      "-vf",
      vf,
      "-loop",
      "0",
      outGifPath,
    ],
    { timeout: 45000, maxBuffer: 10 * 1024 * 1024 }
  );

  return { fps, width: size, height: size };
}

async function runConversionJob(payload) {
  const { albumKey, videoUrl } = payload;
  if (!albumKey || activeJobs.has(albumKey)) return;

  activeJobs.add(albumKey);
  const id = crypto.randomUUID();
  const outGifPath = path.join("/tmp", `gif-${id}.gif`);

  try {
    if (!videoUrl || typeof videoUrl !== "string" || !videoUrl.startsWith("https://")) {
      await reportResult({
        albumKey,
        status: "unavailable",
        reason: "missing_source_video_url",
      });
      return;
    }

    const meta = await renderLightGif(videoUrl, outGifPath);
    const gifBuffer = await fs.promises.readFile(outGifPath);

    if (gifBuffer.byteLength === 0 || gifBuffer.byteLength > 2_500_000) {
      await reportResult({
        albumKey,
        status: "unavailable",
        reason: "gif_size_out_of_bounds",
      });
      return;
    }

    await reportResult({
      albumKey,
      status: "ready",
      gifBuffer,
      meta,
    });
  } catch {
    try {
      await reportResult({
        albumKey,
        status: "unavailable",
        reason: "ffmpeg_or_upload_failed",
      });
    } catch {
      // Evitar fallos no controlados en segundo plano
    }
  } finally {
    activeJobs.delete(albumKey);
    await fs.promises.rm(outGifPath, { force: true }).catch(() => {});
  }
}

app.post("/convert", (req, res) => {
  if (SHARED_SECRET) {
    const auth = req.headers.authorization || "";
    if (auth !== `Bearer ${SHARED_SECRET}`) {
      return res.status(401).json({ error: "unauthorized" });
    }
  }

  const payload = req.body || {};
  if (!payload.albumKey) {
    return res.status(400).json({ error: "missing_album_key" });
  }

  res.status(202).json({ accepted: true, albumKey: payload.albumKey });
  void runConversionJob(payload);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`GIF converter listening on port ${PORT}`);
});

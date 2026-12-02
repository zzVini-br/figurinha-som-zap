import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kb, log } from './log.js';

export const STICKER_SIZE = 512;
export const MAX_WEBP_BYTES = 500 * 1000;
export const MAX_AUDIO_BYTES = 950 * 1000;
const EXIF_RESERVE = 2_000;

const BREW_FULL = '/opt/homebrew/opt/ffmpeg-full/bin';
export const FFMPEG = process.env.FFMPEG_PATH ?? (existsSync(`${BREW_FULL}/ffmpeg`) ? `${BREW_FULL}/ffmpeg` : 'ffmpeg');
export const FFPROBE = process.env.FFPROBE_PATH ?? (existsSync(`${BREW_FULL}/ffprobe`) ? `${BREW_FULL}/ffprobe` : 'ffprobe');

function run(bin: string, args: string[], timeoutMs = 120_000): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
      const err = stderr.toString();
      if (error) reject(new Error(`${bin.split('/').pop()} falhou: ${err.trim().split('\n').slice(-3).join(' | ') || error.message}`));
      else resolve({ stdout, stderr: err });
    });
  });
}
const ffmpeg = (args: string[], timeoutMs?: number) => run(FFMPEG, ['-hide_banner', '-y', ...args], timeoutMs);

export async function checkFfmpeg(): Promise<void> {
  const { stdout } = await run(FFMPEG, ['-hide_banner', '-encoders']);
  const text = stdout.toString();
  const missing = ['libwebp_anim', 'libopus'].filter(e => !new RegExp(`\\s${e}\\s`).test(text));
  if (missing.length) {
    throw new Error(`ffmpeg em "${FFMPEG}" sem ${missing.join(', ')}. Rode: brew install ffmpeg-full (ou defina FFMPEG_PATH).`);
  }
  log('ffmpeg', `ok: ${FFMPEG} (libwebp_anim + libopus)`);
}

export type MediaInfo = { duration: number; hasVideo: boolean; hasAudio: boolean; isStill: boolean; width: number; height: number };

export async function probe(file: string): Promise<MediaInfo> {
  const { stdout } = await run(FFPROBE, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]);
  const data = JSON.parse(stdout.toString()) as {
    format?: { duration?: string; format_name?: string };
    streams?: { codec_type: string; codec_name: string; width?: number; height?: number; nb_frames?: string; duration?: string }[];
  };
  const streams = data.streams ?? [];
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.find(s => s.codec_type === 'audio');
  const format = data.format?.format_name ?? '';
  const duration = Number(data.format?.duration ?? video?.duration ?? audio?.duration ?? 0) || 0;
  const imageCodecs = ['png', 'mjpeg', 'bmp', 'tiff', 'webp', 'heic', 'hevc_image'];
  const isStill = !!video && (format.includes('image2') || format.includes('_pipe') || format === 'webp_pipe' ||
    (imageCodecs.includes(video.codec_name) && !audio && duration < 0.1));
  return { duration, hasVideo: !!video, hasAudio: !!audio, isStill, width: video?.width ?? 0, height: video?.height ?? 0 };
}

type Step = readonly [fps: number, quality: number, detail: number];
const LADDER: readonly Step[] = [
  [20, 70, 512], [15, 60, 512], [15, 50, 448], [15, 45, 384], [12, 40, 320],
  [12, 35, 256], [10, 30, 224], [10, 25, 192], [8, 20, 160], [6, 15, 128],
  [5, 10, 112], [4, 8, 96], [3, 5, 80], [2, 3, 64], [2, 0, 48], [1, 0, 48], [1, 0, 32],
];

const SAMPLE_WINDOWS = 3;
const SAMPLE_SECONDS = 1;
const PREDICT_MARGIN = 0.9;

function sampleStarts(seconds: number): number[] {
  if (seconds <= SAMPLE_WINDOWS * SAMPLE_SECONDS) return [0];
  return Array.from({ length: SAMPLE_WINDOWS }, (_, i) => ((seconds - SAMPLE_SECONDS) * (i + 0.5)) / SAMPLE_WINDOWS);
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!, i);
    }
  }));
  return results;
}

async function predictSizes(src: string, seconds: number, ladder: readonly Step[], dir: string): Promise<number[]> {
  const starts = sampleStarts(seconds);
  const windowSeconds = starts.length === 1 ? seconds : SAMPLE_SECONDS;
  const jobs = ladder.flatMap((step, s) => starts.map((start, w) => ({ step, s, start, out: join(dir, `amostra-${s}-${w}.webp`) })));
  const sizes = await mapLimit(jobs, 4, job => encodeWebp(src, false, windowSeconds, job.step, job.out, job.start).then(b => b.length));
  return ladder.map((_, s) => {
    const total = jobs.reduce((sum, job, i) => (job.s === s ? sum + sizes[i]! : sum), 0);
    return (total / (starts.length * windowSeconds)) * seconds;
  });
}

function visualFilter([fps, , detail]: Step): string {
  const S = STICKER_SIZE;
  const crop = process.env.FIT === 'crop';
  const shrink = crop
    ? `scale=${detail}:${detail}:force_original_aspect_ratio=increase:flags=area,crop=${detail}:${detail}`
    : `scale=${detail}:${detail}:force_original_aspect_ratio=decrease:flags=area`;
  const grow = crop
    ? `scale=${S}:${S}:flags=bicubic,format=rgba`
    : `scale=${S}:${S}:force_original_aspect_ratio=decrease:flags=bicubic,format=rgba,pad=${S}:${S}:(ow-iw)/2:(oh-ih)/2:color=black@0`;
  return `fps=${fps},${shrink},${grow},setsar=1,format=yuva420p`;
}

async function encodeWebp(src: string, still: boolean, seconds: number, step: Step, out: string, start = 0): Promise<Buffer> {
  const [, quality] = step;
  const seek = start > 0 ? ['-ss', start.toFixed(3)] : [];
  const input = still ? ['-loop', '1', '-t', seconds.toFixed(3), '-i', src] : [...seek, '-t', seconds.toFixed(3), '-i', src];
  await ffmpeg(['-loglevel', 'error', ...input, '-an', '-vf', visualFilter(step),
    '-c:v', 'libwebp_anim', '-lossless', '0', '-quality', String(quality), '-compression_level', '4',
    '-loop', '0', '-f', 'webp', out]);
  return readFile(out);
}

export function webpInfo(webp: Buffer): { width: number; height: number; frames: number; durationMs: number; animated: boolean } {
  if (webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') throw new Error('não é WebP');
  let offset = 12, width = 0, height = 0, frames = 0, durationMs = 0, animated = false;
  while (offset + 8 <= webp.length) {
    const type = webp.toString('ascii', offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (type === 'VP8X') {
      animated = (webp[body]! & 0x02) !== 0;
      width = webp.readUIntLE(body + 4, 3) + 1;
      height = webp.readUIntLE(body + 7, 3) + 1;
    } else if (type === 'ANMF') {
      frames++;
      durationMs += webp.readUIntLE(body + 12, 3);
    }
    offset = body + size + (size % 2);
  }
  return { width, height, frames, durationMs, animated };
}

function riffChunk(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.write(type, 0, 'ascii');
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload, payload.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

export function addStickerExif(webp: Buffer, packName: string, publisher: string): Buffer {
  const json = Buffer.from(JSON.stringify({
    'sticker-pack-id': randomUUID(),
    'sticker-pack-name': packName,
    'sticker-pack-publisher': publisher,
    emojis: ['🔊'],
  }), 'utf8');
  const tiff = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00]);
  tiff.writeUInt32LE(json.length, 14);
  const exif = riffChunk('EXIF', Buffer.concat([tiff, json]));

  const chunks: Buffer[] = [];
  let offset = 12;
  while (offset + 8 <= webp.length) {
    const type = webp.toString('ascii', offset, offset + 4), size = webp.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size % 2);
    if (type !== 'EXIF') chunks.push(Buffer.from(webp.subarray(offset, end)));
    offset = end;
  }
  if (chunks[0]?.toString('ascii', 0, 4) !== 'VP8X') throw new Error('WebP sem VP8X (esperado WebP animado)');
  chunks[0][8] = chunks[0][8]! | 0x08;
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks, exif]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

async function encodeAudio(src: string, seconds: number, bitrateK: number, out: string): Promise<Buffer> {
  const t = seconds.toFixed(3);
  const fadeOutAt = Math.max(0, seconds - 0.08).toFixed(3);
  await ffmpeg(['-loglevel', 'error', '-i', src,
    '-vn', '-sn', '-dn', '-map', '0:a:0', '-ac', '1', '-ar', '48000',
    '-af', `aresample=async=1:first_pts=0,apad,afade=t=in:d=0.02,afade=t=out:st=${fadeOutAt}:d=0.08`,
    '-t', t, '-c:a', 'libopus', '-b:a', `${bitrateK}k`, '-application', 'audio',
    '-map_metadata', '-1', '-f', 'ogg', out]);
  return readFile(out);
}

export async function waveform(oggFile: string): Promise<Uint8Array> {
  const { stdout: pcm } = await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', oggFile, '-f', 's16le', '-ac', '1', '-ar', '8000', '-']);
  const samples = Math.floor(pcm.length / 2), bars = 64;
  const levels = new Array<number>(bars).fill(0);
  const per = Math.max(1, Math.floor(samples / bars));
  for (let b = 0; b < bars; b++) {
    let sum = 0, n = 0;
    for (let i = b * per; i < Math.min(samples, (b + 1) * per); i++, n++) sum += Math.abs(pcm.readInt16LE(i * 2));
    levels[b] = n ? sum / n : 0;
  }
  const peak = Math.max(...levels) || 1;
  return Uint8Array.from(levels.map(v => Math.round((v / peak) * 100)));
}

export type SoundStickerFiles = {
  webp: Buffer;
  ogg: Buffer;
  oggPath: string;
  durationMs: number;
  waveform: Uint8Array;
  cleanup: () => Promise<void>;
};

export type BuildOptions = {
  visual: string;
  audio?: string;
  maxSeconds?: number;
  packName?: string;
  publisher?: string;
};

export async function buildSoundSticker(opts: BuildOptions): Promise<SoundStickerFiles> {
  const maxSeconds = opts.maxSeconds ?? Number(process.env.MAX_SECONDS ?? 60);
  const dir = await mkdtemp(join(tmpdir(), 'wa-sound-sticker-'));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    const visual = await probe(opts.visual);
    if (!visual.hasVideo) throw new Error('a mídia visual não tem imagem/vídeo');
    const audioSrc = opts.audio ?? opts.visual;
    const audio = opts.audio ? await probe(opts.audio) : visual;
    if (!audio.hasAudio) throw new Error(opts.audio ? 'o arquivo de áudio não tem faixa de som' : 'o vídeo não tem áudio (mande um áudio junto)');
    log('convert', `visual: ${visual.isStill ? 'imagem' : 'vídeo'} ${visual.width}x${visual.height} ${visual.duration.toFixed(2)}s | ` +
      `áudio: ${opts.audio ? 'arquivo separado' : 'do vídeo'} ${audio.duration.toFixed(2)}s`);

    let seconds = visual.isStill ? audio.duration : visual.duration;
    if (!seconds || seconds <= 0) seconds = audio.duration || maxSeconds;
    seconds = Math.min(seconds, maxSeconds);

    const budget = MAX_WEBP_BYTES - EXIF_RESERVE;
    const webpPath = join(dir, 'sticker.webp');
    let webp: Buffer | undefined;
    for (let attempt = 0; attempt < 4 && !webp; attempt++) {
      const ladder: readonly Step[] = visual.isStill ? [[5, 75, 512], [5, 50, 384], [2, 40, 256], [1, 20, 128]] : LADDER;
      let first = 0;
      if (!visual.isStill) {
        const predicted = await predictSizes(opts.visual, seconds, ladder, dir);
        const fit = predicted.findIndex(size => size <= budget * PREDICT_MARGIN);
        first = fit < 0 ? ladder.length - 1 : fit;
        const [fps, quality, detail] = ladder[first]!;
        log('convert', `previsão por amostras: começando em ${fps}fps q${quality} ${detail}px (~${kb(predicted[first]!)})`);
      }
      for (let i = first; i < ladder.length; i++) {
        const step = ladder[i]!;
        const out = await encodeWebp(opts.visual, visual.isStill, seconds, step, webpPath);
        log('convert', `webp ${seconds.toFixed(2)}s ${step[0]}fps q${step[1]} ${step[2]}px -> ${kb(out.length)}${out.length > budget ? ' (grande demais)' : ''}`);
        if (out.length <= budget) {
          webp = out;
          if (i === first && i > 0 && out.length < budget * 0.85) {
            const better = ladder[i - 1]!;
            const upgradePath = join(dir, 'melhor.webp');
            const up = await encodeWebp(opts.visual, visual.isStill, seconds, better, upgradePath);
            log('convert', `sobrou espaço; tentando ${better[0]}fps q${better[1]} ${better[2]}px -> ${kb(up.length)}${up.length > budget ? ' (grande demais)' : ''}`);
            if (up.length <= budget) webp = up;
          }
          break;
        }
        if (out.length > budget * 2.5) i += 2;
        else if (out.length > budget * 1.6) i += 1;
      }
      if (!webp) {
        seconds = Math.max(1, seconds * 0.8);
        log('convert', `nem no mínimo absoluto coube; último recurso: encurtando para ${seconds.toFixed(2)}s`);
      }
    }
    if (!webp) throw new Error('não consegui deixar o WebP abaixo de 500 KB');

    const info = webpInfo(webp);
    const durationMs = info.durationMs || Math.round(seconds * 1000);
    webp = addStickerExif(webp, opts.packName ?? process.env.PACK_NAME ?? 'Figurinhas com som',
      opts.publisher ?? process.env.PACK_PUBLISHER ?? 'wa-sound-sticker');
    log('convert', `webp final: ${info.width}x${info.height}, ${info.frames} quadros, ${durationMs} ms, ${kb(webp.length)} (com EXIF)`);

    const oggPath = join(dir, 'audio.ogg');
    let ogg: Buffer | undefined;
    for (const bitrate of [64, 48, 32, 24, 16]) {
      const out = await encodeAudio(audioSrc, durationMs / 1000, bitrate, oggPath);
      log('convert', `ogg/opus mono 48kHz ${bitrate}k ${(durationMs / 1000).toFixed(2)}s -> ${kb(out.length)}`);
      if (out.length <= MAX_AUDIO_BYTES) { ogg = out; break; }
    }
    if (!ogg) throw new Error('áudio ficou acima de 950 KB');
    const wave = await waveform(oggPath);
    return { webp, ogg, oggPath, durationMs, waveform: wave, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

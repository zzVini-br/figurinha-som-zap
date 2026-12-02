import { createCipheriv, createHash, createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  generateWAMessageFromContent, getMediaKeys, prepareWAMessageMedia, proto,
  type WAMessage, type WASocket,
} from '@whiskeysockets/baileys';
import type { SoundStickerFiles } from './convert.js';
import { kb, log, step } from './log.js';

export type SoundMode = '26' | '134';
export const DEFAULT_MODE: SoundMode = process.env.SOUND_STICKER_MODE === '134' ? '134' : '26';

const F_MSG_STICKER = 26;
const F_STICKER_AUDIO = 26;
const F_AUDIO_STICKER = 134;
const F_FUTURE_PROOF_MSG = 1;
const AUDIO_MIME = 'audio/ogg; codecs=opus';

function varint(value: number): Buffer {
  const out: number[] = [];
  do {
    let byte = value % 128;
    value = Math.floor(value / 128);
    if (value) byte |= 0x80;
    out.push(byte);
  } while (value);
  return Buffer.from(out);
}

export function lenField(field: number, payload: Uint8Array): Buffer {
  return Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload]);
}

export type RawField = { field: number; wire: number; value?: number; bytes?: Buffer };

export function rawFields(data: Uint8Array): RawField[] {
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const fields: RawField[] = [];
  let pos = 0;
  const readVarint = () => {
    let result = 0, mul = 1, byte: number;
    do {
      if (pos >= buf.length) throw new Error('protobuf truncado');
      byte = buf[pos++]!;
      result += (byte & 0x7f) * mul;
      mul *= 128;
    } while (byte & 0x80);
    return result;
  };
  while (pos < buf.length) {
    const tag = readVarint(), field = Math.floor(tag / 8), wire = tag % 8;
    if (field === 0) throw new Error('campo 0');
    if (wire === 0) fields.push({ field, wire, value: readVarint() });
    else if (wire === 1) { pos += 8; fields.push({ field, wire }); }
    else if (wire === 5) { pos += 4; fields.push({ field, wire }); }
    else if (wire === 2) {
      const size = readVarint();
      if (pos + size > buf.length) throw new Error('protobuf truncado');
      fields.push({ field, wire, bytes: buf.subarray(pos, pos + size) });
      pos += size;
    } else throw new Error(`wire type ${wire}`);
    if (pos > buf.length) throw new Error('protobuf truncado');
  }
  return fields;
}

const sub = (data: Uint8Array | undefined, field: number) => {
  if (!data) return undefined;
  try { return rawFields(data).find(f => f.field === field && f.wire === 2)?.bytes; } catch { return undefined; }
};

export function describeRaw(data: Uint8Array, indent = ''): string {
  const lines: string[] = [];
  for (const f of rawFields(data)) {
    if (f.wire !== 2) { lines.push(`${indent}#${f.field} ${f.wire === 0 ? `varint = ${f.value}` : `fixed${f.wire === 1 ? 64 : 32}`}`); continue; }
    const bytes = f.bytes!;
    const text = bytes.toString('utf8');
    if (bytes.length < 400 && /^[\x20-\x7e]+$/.test(text)) {
      lines.push(`${indent}#${f.field} text(${bytes.length}) = ${/^https?:|^\/[ov]\//.test(text) ? '<url>' : JSON.stringify(text)}`);
      continue;
    }
    let nested = false;
    try { if (bytes.length > 1) { rawFields(bytes); nested = true; } } catch {  }
    lines.push(nested
      ? `${indent}#${f.field} message(${bytes.length}) {\n${describeRaw(bytes, `${indent}  `)}\n${indent}}`
      : `${indent}#${f.field} bytes(${bytes.length})`);
  }
  return lines.join('\n');
}

export function findSoundSticker(message: Uint8Array): { path: string; sticker: Buffer; audio?: Buffer } | undefined {
  const tryAt = (msg: Uint8Array | undefined, prefix: string): ReturnType<typeof findSoundSticker> => {
    if (!msg) return undefined;
    const viaWrapper = sub(sub(msg, F_AUDIO_STICKER), F_FUTURE_PROOF_MSG);
    const wrapped = sub(viaWrapper, F_MSG_STICKER);
    if (wrapped) return { path: `${prefix}134.1.26`, sticker: wrapped, audio: sub(wrapped, F_STICKER_AUDIO) };
    const direct = sub(msg, F_MSG_STICKER);
    if (direct) return { path: `${prefix}26`, sticker: direct, audio: sub(direct, F_STICKER_AUDIO) };
    return undefined;
  };
  return tryAt(message, '')
    ?? tryAt(sub(sub(message, 31), 2), '31(deviceSent).2.')
    ?? tryAt(sub(sub(message, 40), 1), '40(ephemeral).1.')
    ?? tryAt(sub(sub(message, 37), 1), '37(viewOnce).1.');
}

const audioBySticker = new Map<string, { bytes: Uint8Array; at: number }>();
const TTL_MS = 60 * 60 * 1000;
export const WRAPPER = Symbol.for('wa-sound-sticker.134');
type Marked = proto.IMessage & { [WRAPPER]?: Uint8Array };

const keyOf = (sha: Uint8Array) => Buffer.from(sha).toString('base64');

let patched = false;
export function installProtoPatches(): void {
  if (patched) return;
  patched = true;

  const Sticker = proto.Message.StickerMessage;
  const origSticker = Sticker.encode;
  Sticker.encode = function (message: proto.Message.IStickerMessage, writer?: Parameters<typeof origSticker>[1]) {
    const w = origSticker.call(Sticker, message, writer);
    const entry = message?.fileSha256 ? audioBySticker.get(keyOf(message.fileSha256)) : undefined;
    if (entry && Date.now() - entry.at < TTL_MS) w.uint32(F_STICKER_AUDIO * 8 + 2).bytes(entry.bytes);
    return w;
  } as typeof origSticker;

  const origMessage = proto.Message.encode;
  proto.Message.encode = function (message: Marked, writer?: Parameters<typeof origMessage>[1]) {
    const wrapper = message?.[WRAPPER];
    if (!wrapper) return origMessage.call(proto.Message, message, writer);
    const { stickerMessage: _omit, ...rest } = message;
    const w = origMessage.call(proto.Message, rest, writer);
    w.uint32(F_AUDIO_STICKER * 8 + 2).bytes(wrapper);
    return w;
  } as typeof origMessage;

  const origDecode = proto.Message.decode as (...args: unknown[]) => proto.Message;
  proto.Message.decode = function (...args: unknown[]) {
    const message = origDecode.apply(proto.Message, args);
    const [src] = args;
    if (src instanceof Uint8Array) {
      try { onReceivedRaw(src, message); } catch (e) { log('inspect', `erro ao inspecionar: ${(e as Error).message}`); }
    }
    return message;
  } as unknown as typeof proto.Message.decode;

  log('patch', 'encoder/decoder protobuf do Baileys adaptados (StickerMessage.26 e Message.134)');
}

export type ReceivedSound = { path: string; audio?: proto.Message.IAudioMessage };
export const receivedSound = new WeakMap<object, ReceivedSound>();

function onReceivedRaw(raw: Uint8Array, message: proto.Message): void {
  const found = findSoundSticker(raw);
  if (!found) return;
  const audio = found.audio ? proto.Message.AudioMessage.decode(found.audio) : undefined;
  if (found.path.endsWith('134.1.26') && !message.stickerMessage) {
    message.stickerMessage = proto.Message.StickerMessage.decode(found.sticker);
  }
  receivedSound.set(message, { path: found.path, audio });
  log('inspect', `figurinha recebida (campo ${found.path}) ${audio
    ? `COM SOM: AudioMessage ${found.audio!.length} B, ${audio.seconds}s, ptt=${audio.ptt}, mime=${audio.mimetype}, sidecar=${audio.streamingSidecar?.length ?? 0} B, waveform=${audio.waveform?.length ?? 0} B`
    : 'sem som'}`);
  if (process.env.DUMP_STICKERS !== '0') {
    mkdirSync('debug', { recursive: true });
    const file = join('debug', `recebida-${Date.now()}.txt`);
    writeFileSync(file, describeRaw(raw) + '\n');
    log('inspect', `estrutura protobuf salva em ${file}`);
  }
}

async function streamingSidecar(audio: Buffer, mediaKey: Uint8Array, fileEncSha256: Uint8Array): Promise<Buffer> {
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio');
  if (!macKey) throw new Error('não consegui derivar a macKey do áudio');
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const enc = Buffer.concat([cipher.update(audio), cipher.final()]);
  const mac = createHmac('sha256', macKey).update(iv).update(enc).digest().subarray(0, 10);
  const hash = createHash('sha256').update(enc).update(mac).digest();
  if (!hash.equals(Buffer.from(fileEncSha256))) throw new Error('áudio cifrado não confere com o upload');
  const parts: Buffer[] = [];
  for (let start = 0; start < enc.length; start += 65536) {
    const prev = start === 0 ? iv : enc.subarray(start - 16, start);
    parts.push(createHmac('sha256', macKey).update(prev).update(enc.subarray(start, start + 65536)).digest().subarray(0, 10));
  }
  return Buffer.concat(parts);
}

export function attachAudio(content: proto.IMessage, audioBytes: Uint8Array, mode: SoundMode): void {
  installProtoPatches();
  const sticker = content.stickerMessage;
  if (!sticker?.fileSha256) throw new Error('mensagem sem stickerMessage/fileSha256');
  if (mode === '26') {
    audioBySticker.set(keyOf(sticker.fileSha256), { bytes: audioBytes, at: Date.now() });
  } else {
    const stickerBytes = Buffer.concat([proto.Message.StickerMessage.encode(sticker).finish(), lenField(F_STICKER_AUDIO, audioBytes)]);
    (content as Marked)[WRAPPER] = lenField(F_FUTURE_PROOF_MSG, lenField(F_MSG_STICKER, stickerBytes));
  }
}

export type SendOptions ={ quoted?: WAMessage; mode?: SoundMode };

export async function sendSoundSticker(sock: WASocket, jid: string, files: SoundStickerFiles, opts: SendOptions = {}): Promise<WAMessage> {
  installProtoPatches();
  const mode = opts.mode ?? DEFAULT_MODE;
  const seconds = Math.max(1, Math.ceil(files.durationMs / 1000));
  const ptt = process.env.AUDIO_PTT === 'true';
  const upload = { upload: sock.waUploadToServer, mediaUploadTimeoutMs: 60_000 };

  const [uploadedAudio, uploadedSticker] = await Promise.all([
    step('upload', `áudio (${kb(files.ogg.length)})`, () => prepareWAMessageMedia({ audio: files.ogg, mimetype: AUDIO_MIME, seconds, ptt: false }, upload)),
    step('upload', `figurinha (${kb(files.webp.length)})`, () => prepareWAMessageMedia({ sticker: files.webp, isAnimated: true }, upload)),
  ]);
  const a = uploadedAudio.audioMessage, s = uploadedSticker.stickerMessage;
  if (!a?.mediaKey || !a.fileEncSha256 || !s?.fileSha256) throw new Error('upload não devolveu as chaves de mídia');

  const audioMessage = proto.Message.AudioMessage.create({
    url: a.url, directPath: a.directPath, mimetype: AUDIO_MIME,
    fileSha256: a.fileSha256, fileEncSha256: a.fileEncSha256, fileLength: a.fileLength,
    mediaKey: a.mediaKey, mediaKeyTimestamp: a.mediaKeyTimestamp ?? Math.floor(Date.now() / 1000),
    seconds, ptt,
    streamingSidecar: await streamingSidecar(files.ogg, a.mediaKey, a.fileEncSha256),
    waveform: files.waveform,
  });
  const audioBytes = proto.Message.AudioMessage.encode(audioMessage).finish();

  const msg = generateWAMessageFromContent(jid, { stickerMessage: s }, { userJid: sock.user!.id, quoted: opts.quoted });
  const content = msg.message as Marked;
  const sticker = content.stickerMessage!;
  sticker.isAnimated = true;
  sticker.width = 512;
  sticker.height = 512;

  attachAudio(content, audioBytes, mode);

  const encoded = proto.Message.encode(content).finish();
  const found = findSoundSticker(encoded);
  log('check', found?.audio
    ? `modo ${mode}: áudio embutido em Message.${found.path}.${F_STICKER_AUDIO} (${audioBytes.length} B, ${seconds}s, ptt=${ptt}) — mensagem ${encoded.length} B`
    : `modo ${mode}: o áudio NÃO está embutido! vai chegar mudo`);
  if (process.env.DUMP_STICKERS !== '0') {
    mkdirSync('debug', { recursive: true });
    writeFileSync(join('debug', `enviada-${msg.key.id}.txt`), describeRaw(encoded) + '\n');
  }

  sentMessages.set(msg.key.id!, content);
  await step('envio', `relayMessage para ${jid} (id ${msg.key.id})`, () => sock.relayMessage(jid, content, { messageId: msg.key.id! }));
  return msg;
}

export const sentMessages = new Map<string, proto.IMessage>();

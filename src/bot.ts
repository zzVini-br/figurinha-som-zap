import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createWriteStream } from 'node:fs';
import {
  downloadContentFromMessage, normalizeMessageContent, proto, type WAMessage, type WASocket,
} from '@whiskeysockets/baileys';
import { connect } from './connect.js';
import { buildSoundSticker, checkFfmpeg } from './convert.js';
import { log } from './log.js';
import { sendSoundSticker, sentMessages, type SoundMode } from './sound-sticker.js';

type Media =
  | { kind: 'video'; msg: proto.Message.IVideoMessage }
  | { kind: 'image'; msg: proto.Message.IImageMessage }
  | { kind: 'audio'; msg: proto.Message.IAudioMessage };

const COMMAND = /^!som(?:\s+(26|134))?\s*$/i;
const MAX_AGE_S = 120;

const lastVisual = new Map<string, Media>();
const lastAudio = new Map<string, Media>();

function mediaOf(content: proto.IMessage | null | undefined): Media | undefined {
  if (!content) return undefined;
  if (content.videoMessage) return { kind: 'video', msg: content.videoMessage };
  if (content.imageMessage) return { kind: 'image', msg: content.imageMessage };
  if (content.audioMessage) return { kind: 'audio', msg: content.audioMessage };
  return undefined;
}

function textAndContext(content: proto.IMessage): { text: string; context?: proto.IContextInfo | null } {
  if (content.conversation) return { text: content.conversation };
  const m = content.extendedTextMessage ?? content.videoMessage ?? content.imageMessage ?? content.audioMessage;
  const text = (m as { text?: string; caption?: string } | null | undefined)?.text
    ?? (m as { caption?: string } | null | undefined)?.caption ?? '';
  return { text, context: m?.contextInfo };
}

async function download(media: Media, dir: string, name: string): Promise<string> {
  const ext = media.kind === 'video' ? 'mp4' : media.kind === 'image' ? 'jpg' : 'ogg';
  const file = join(dir, `${name}.${ext}`);
  const stream = await downloadContentFromMessage(media.msg, media.kind);
  await pipeline(stream, createWriteStream(file));
  return file;
}

async function reply(sock: WASocket, msg: WAMessage, text: string) {
  const sent = await sock.sendMessage(msg.key.remoteJid!, { text }, { quoted: msg });
  if (sent?.key.id && sent.message) sentMessages.set(sent.key.id, sent.message);
}

async function handle(sock: WASocket, msg: WAMessage): Promise<void> {
  const chat = msg.key.remoteJid!;
  const content = normalizeMessageContent(msg.message);
  if (!content) return;

  const own = mediaOf(content);
  const { text, context } = textAndContext(content);
  const match = COMMAND.exec(text.trim());

  if (own?.kind === 'audio') lastAudio.set(chat, own);
  else if (own && !match) lastVisual.set(chat, own);
  if (!match) return;

  const mode = match[1] as SoundMode | undefined;
  const quoted = mediaOf(normalizeMessageContent(context?.quotedMessage));
  let visual: Media | undefined, audio: Media | undefined;

  if (own && own.kind !== 'audio') {
    visual = own;
    if (quoted?.kind === 'audio') audio = quoted;
    else if (own.kind === 'image') audio = lastAudio.get(chat);
  } else if (quoted?.kind === 'video') {
    visual = quoted;
  } else if (quoted?.kind === 'audio') {
    audio = quoted;
    visual = lastVisual.get(chat);
  } else if (quoted?.kind === 'image') {
    visual = quoted;
    audio = lastAudio.get(chat);
  }

  log('bot', `"!som"${mode ? ` (modo ${mode})` : ''} em ${chat} de ${msg.key.fromMe ? 'mim' : msg.key.participant ?? chat}: ` +
    `visual=${visual?.kind ?? '-'} áudio=${audio ? audio.kind : visual?.kind === 'video' ? 'do vídeo' : '-'}`);

  if (!visual) {
    await reply(sock, msg, 'Mande um vídeo com a legenda !som, ou responda a um vídeo com !som. ' +
      'Para imagem + áudio: mande a imagem com a legenda !som respondendo ao áudio.');
    return;
  }
  if (visual.kind === 'image' && !audio) {
    await reply(sock, msg, 'Faltou o áudio: mande a imagem com legenda !som respondendo a um áudio.');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'wa-sound-in-'));
  try {
    const visualFile = await download(visual, dir, 'visual');
    const audioFile = audio ? await download(audio, dir, 'audio') : undefined;
    log('bot', `mídias baixadas em ${dir}`);
    const files = await buildSoundSticker({ visual: visualFile, audio: audioFile });
    try {
      await sendSoundSticker(sock, chat, files, { quoted: msg, mode });
      log('bot', 'figurinha com som enviada');
    } finally {
      await files.cleanup();
    }
  } catch (error) {
    log('bot', `erro: ${(error as Error).stack ?? error}`);
    await reply(sock, msg, `Não consegui fazer a figurinha: ${(error as Error).message}`).catch(() => {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main() {
  await checkFfmpeg();
  let queue = Promise.resolve();
  const conn = await connect(sock => {
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      for (const msg of messages) {
        if (!msg.message || !msg.key.remoteJid || msg.key.remoteJid === 'status@broadcast') continue;
        if (msg.key.id && sentMessages.has(msg.key.id)) continue;
        const age = Date.now() / 1000 - Number(msg.messageTimestamp ?? 0);
        if (type !== 'notify' && age > MAX_AGE_S) continue;
        queue = queue.then(() => handle(conn.current(), msg)).catch(e => log('bot', `erro: ${e}`));
      }
    });
  });
  await conn.ready();
  log('bot', 'pronto. Mande um vídeo com legenda "!som" (pode ser no "Mensagem para você").');
}

main().catch(error => {
  log('erro', (error as Error).stack ?? String(error));
  process.exit(1);
});

import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { connect } from './connect.js';
import { buildSoundSticker, checkFfmpeg } from './convert.js';
import { log } from './log.js';
import { sendSoundSticker, type SoundMode } from './sound-sticker.js';

const { values } = parseArgs({
  options: {
    to: { type: 'string' },
    media: { type: 'string' },
    audio: { type: 'string' },
    mode: { type: 'string' },
    seconds: { type: 'string' },
    'dry-run': { type: 'boolean' },
  },
});

function usage(msg: string): never {
  console.error(`${msg}\nUso: npm run send -- --to 5511999999999 --media arquivo.mp4 [--audio som.mp3] [--mode 26|134] [--seconds 10] [--dry-run]`);
  process.exit(2);
}

const expand = (p: string) => resolve(p.replace(/^~(?=\/)/, process.env.HOME ?? '~'));

async function main() {
  if (!values.media) usage('Faltou --media.');
  const media = expand(values.media);
  const audio = values.audio ? expand(values.audio) : undefined;
  for (const f of [media, audio]) if (f && !existsSync(f)) usage(`Arquivo não encontrado: ${f}`);
  if (values.mode && values.mode !== '26' && values.mode !== '134') usage('--mode deve ser 26 ou 134.');
  const dryRun = values['dry-run'];
  if (!dryRun && !values.to) usage('Faltou --to.');

  await checkFfmpeg();
  const files = await buildSoundSticker({ visual: media, audio, maxSeconds: values.seconds ? Number(values.seconds) : undefined });
  try {
    if (dryRun) {
      await mkdir('out', { recursive: true });
      await writeFile(join('out', 'sticker.webp'), files.webp);
      await copyFile(files.oggPath, join('out', 'audio.ogg'));
      log('dry-run', 'arquivos salvos em out/sticker.webp e out/audio.ogg');
      return;
    }
    const digits = values.to!.replace(/\D/g, '');
    const jid = values.to!.includes('@') ? values.to! : `${digits}@s.whatsapp.net`;
    const conn = await connect();
    const sock = await conn.ready();
    if (!jid.endsWith('@g.us') && !jid.endsWith('@lid')) {
      const [found] = (await sock.onWhatsApp(jid)) ?? [];
      if (!found?.exists) throw new Error(`${digits} não está no WhatsApp`);
    }
    await sendSoundSticker(sock, jid, files, { mode: values.mode as SoundMode | undefined });
    log('envio', 'enviado! aguardando 5 s para os acks antes de sair...');
    await new Promise(r => setTimeout(r, 5_000));
    conn.close();
  } finally {
    await files.cleanup();
  }
  process.exit(0);
}

main().catch(error => {
  log('erro', (error as Error).stack ?? String(error));
  process.exit(1);
});

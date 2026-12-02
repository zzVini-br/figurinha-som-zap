import makeWASocket, {
  Browsers, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore,
  useMultiFileAuthState, type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import { rmSync } from 'node:fs';
import QRCode from 'qrcode';
import qrcode from 'qrcode-terminal';
import { log } from './log.js';
import { installProtoPatches, sentMessages } from './sound-sticker.js';

export const AUTH_DIR = process.env.AUTH_DIR ?? 'auth';

export type Connection = {
  current(): WASocket;
  ready(): Promise<WASocket>;
  close(): void;
};

export async function connect(onSocket?: (sock: WASocket) => void): Promise<Connection> {
  installProtoPatches();
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const logger = pino({ level: process.env.BAILEYS_LOG ?? 'silent' });
  const { version, isLatest } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined, isLatest: false }));
  log('conexão', `versão do WhatsApp Web: ${version?.join('.') ?? 'padrão do Baileys'}${isLatest ? ' (última)' : ''}`);

  let sock!: WASocket;
  let closed = false;
  let waiters: ((s: WASocket) => void)[] = [];
  let isOpen = false;

  const start = () => {
    isOpen = false;
    sock = makeWASocket({
      version,
      logger,
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
      browser: Browsers.macOS('Desktop'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: async key => (key.id ? sentMessages.get(key.id) : undefined),
    });
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        log('conexão', 'escaneie o QR abaixo: WhatsApp > Dispositivos conectados > Conectar dispositivo');
        qrcode.generate(qr, { small: true });
        QRCode.toFile('qr.png', qr, { width: 400 })
          .then(() => log('conexão', 'QR também salvo em qr.png (atualiza a cada ~20 s)'))
          .catch(() => {});
      }
      if (connection === 'open') {
        isOpen = true;
        rmSync('qr.png', { force: true });
        log('conexão', `conectado como ${sock.user?.id}${sock.user?.lid ? ` (lid ${sock.user.lid})` : ''}`);
        waiters.forEach(w => w(sock));
        waiters = [];
      }
      if (connection === 'close') {
        isOpen = false;
        const code = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
        if (closed) return;
        if (code === DisconnectReason.loggedOut) {
          log('conexão', `sessão encerrada pelo celular. Apague a pasta ${AUTH_DIR}/ e rode de novo para gerar outro QR.`);
          process.exit(1);
        }
        if (code === DisconnectReason.connectionReplaced) {
          log('conexão', 'outra instância conectou com a mesma sessão (bot e CLI ao mesmo tempo?). Encerrando.');
          process.exit(1);
        }
        log('conexão', `caiu (código ${code ?? '?'}: ${lastDisconnect?.error?.message ?? ''}); reconectando...`);
        setTimeout(start, code === DisconnectReason.restartRequired ? 0 : 2_000);
      }
    });
    onSocket?.(sock);
  };
  start();

  return {
    current: () => sock,
    ready: () => (isOpen ? Promise.resolve(sock) : new Promise(resolve => waiters.push(resolve))),
    close: () => { closed = true; sock.end(undefined); },
  };
}

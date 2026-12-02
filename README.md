# figurinha-som-zap

Faz figurinhas com som no WhatsApp a partir de um vídeo, usando [Baileys](https://github.com/WhiskeySockets/Baileys).

> [!WARNING]
> **Use por sua conta e risco.** Cliente não oficial do WhatsApp, sem relação com o WhatsApp/Meta. Pode levar à restrição ou banimento do número: use um número secundário. Fornecido "como está", sem garantia.

## Requisitos

- Node.js 22+
- ffmpeg com libwebp e libopus (no macOS: `brew install ffmpeg-full`)

## Como usar

```bash
npm install
npm run bot
```

Escaneie o QR code em **WhatsApp > Dispositivos conectados > Conectar dispositivo**. A sessão fica salva em `auth/` (não compartilhe essa pasta).

Depois é só mandar um vídeo com a legenda `!som` (ou responder a um vídeo com `!som`) e o bot devolve a figurinha com som.

Para enviar direto pelo terminal (com o bot desligado):

```bash
npm run send -- --to 5511999999999 --media video.mp4
```

## Referências

- [coelhobugado/whatsapp-figurinhas-com-som](https://github.com/coelhobugado/whatsapp-figurinhas-com-som)
- [DavidRamirez206/whatsapp-sound-sticker-bot](https://github.com/DavidRamirez206/whatsapp-sound-sticker-bot)
- [whatsmeow PR #1366](https://github.com/tulir/whatsmeow/pull/1366) (estrutura do AudioStickerMessage)

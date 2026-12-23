---
name: proxyroute-tts
description: Text-to-speech via ProxyRoute /v1/audio/speech using OpenAI / ElevenLabs / Gemini / Edge TTS / Google TTS / MiniMax / Inworld voices. Use when the user wants to convert text to speech, generate audio, voiceover, narrate, or read text aloud.
---

# ProxyRoute — Text-to-Speech

Requires `PROXYROUTE_URL` (and `PROXYROUTE_KEY` if auth enabled). See [setup](../proxyroute/SKILL.md).

Examples are illustrative: substitute model IDs available to your configured provider and gateway key. Provider capabilities and request options may differ. Never send credentials to an untrusted gateway.

## Discover

```bash
# 1) List models
curl $PROXYROUTE_URL/v1/models/tts -H "Authorization: Bearer $PROXYROUTE_KEY" | jq '.data[].id'
# 2) Per-model metadata (params, voicesUrl if voice-by-id)
curl "$PROXYROUTE_URL/v1/models/info?id=el/eleven_multilingual_v2" -H "Authorization: Bearer $PROXYROUTE_KEY"
# 3) List voices (elevenlabs, edge-tts, inworld, local-device). Optional ?lang=vi
curl "$PROXYROUTE_URL/v1/audio/voices?provider=edge-tts&lang=vi" -H "Authorization: Bearer $PROXYROUTE_KEY" | jq '.data[].model'
```

`model` in `/v1/audio/speech` selects the provider and voice, and for some providers the speech model: `edge-tts/vi-VN-HoaiMyNeural`, `el/<voice_id>`, `openai/tts-1/alloy`. For OpenAI, always add the voice. A single segment such as `openai/tts-1` is read as a voice name and fails.

## Endpoint

`POST $PROXYROUTE_URL/v1/audio/speech`

| Field | Required | Notes |
|---|---|---|
| `model` | yes | provider and voice; see the formats below |
| `input` | yes | text to speak |

Query `?response_format=mp3` (default, raw bytes) or `?response_format=json` (`{audio: base64, format}`).

## Examples

Save MP3:

```bash
curl -X POST "$PROXYROUTE_URL/v1/audio/speech" \
  -H "Authorization: Bearer $PROXYROUTE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"openai/tts-1/alloy","input":"Hello world"}' \
  --output speech.mp3
```

JS (save file):

```js
import { writeFile } from "node:fs/promises";
const r = await fetch(`${process.env.PROXYROUTE_URL}/v1/audio/speech`, {
  method: "POST",
  headers: { "Authorization": `Bearer ${process.env.PROXYROUTE_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ model: "openai/tts-1/alloy", input: "Hello" }),
});
await writeFile("speech.mp3", Buffer.from(await r.arrayBuffer()));
```

## Response shape

Default → raw audio bytes (Content-Type `audio/mp3`).

`?response_format=json`:
```json
{ "audio": "SUQzBAAAA...", "format": "mp3" }
```

## Provider quirks (model format)

| Provider | `model` format | Notes |
|---|---|---|
| `openai` | `tts-1/alloy` (model/voice) or just voice | Default model `gpt-4o-mini-tts` |
| `elevenlabs` | `<model_id>/<voice_id>` or `<voice_id>` | Default model `eleven_flash_v2_5`; list voices in Dashboard |
| `openrouter` | `openai/gpt-4o-mini-tts/alloy` | Streamed via chat-completions audio modality |
| `edge-tts` | voice id e.g. `vi-VN-HoaiMyNeural` | **noAuth**; default `vi-VN-HoaiMyNeural` |
| `google-tts` | language code e.g. `en`, `vi` | **noAuth** |
| `local-device` | OS voice name (`say -v ?` / SAPI) | **noAuth**; needs `ffmpeg` |
| `nvidia`, `inworld`, `cartesia`, `playht` | `model/voice` | Provider-specific auth header |
| `coqui`, `tortoise` | speaker / voice id | Localhost noAuth |
| `minimax`, `gemini` | see `/v1/models/tts` | API key auth |

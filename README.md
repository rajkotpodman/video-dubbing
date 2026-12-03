# Video Dubbing

**Video Dubbing** is an Electron + Next.js desktop application for end-to-end video-to-subtitle transcription, AI subtitle translation, voice cloning, TTS dubbing, and hardware-accelerated video composition.

## Key Features

- **Multi-Engine Speech Recognition (ASR)**: Supports local and cloud transcription engines including `whisper.cpp`, `faster-whisper`, `FunASR`, `Qwen3-ASR`, `FireRedASR`, `NVIDIA Parakeet`, `Whisper CLI`, and cloud ASR providers (OpenAI-compatible, Deepgram, ElevenLabs, Gladia, Aliyun, Tencent, Volcengine, Xfyun).
- **AI & Traditional Subtitle Translation**: Supports OpenAI-compatible LLMs, Azure OpenAI, Anthropic/Claude, Google, DeepLX, Baidu, Tencent, Volcengine, and more, with context-aware glossaries and alignment.
- **AI TTS Dubbing & Voice Cloning**: Supports local TTS (Sherpa-ONNX / Kokoro) and cloud TTS/voice cloning (Azure Speech, Edge TTS, ElevenLabs, Volcengine, OpenAI-compatible).
- **Proofreading & Timeline Studio**: Interactive subtitle proofreading, waveform inspection, inline AI refinement, and ASS/SRT styling & burn-in preview.
- **Hardware Acceleration**: CUDA, Vulkan, and platform-native FFmpeg acceleration support.

## Tech Stack

- **Desktop Shell**: Electron (`nextron`)
- **Frontend**: Next.js 14, React 18, TypeScript, Tailwind CSS, Radix UI
- **Backend / Main Process**: Node.js, TypeScript, FFmpeg, Sherpa-ONNX, Whisper native addons

## Getting Started

### Prerequisites

- **Node.js** >= 20
- **npm** or **yarn**
- **Python** 3.10+ (for Python-based ASR/TTS runtimes where applicable)
- **Git**

### Installation

```bash
git clone https://github.com/rajkotpodman/video-dubbing.git
cd video-dubbing
npm install
```

### Development

Run the Nextron development environment (starts both Next.js renderer on port `8888` and the Electron desktop window):

```bash
npm run dev
```

### Build

```bash
npm run build
```

### Typecheck & Tests

```bash
npm run typecheck
npm run test:renderer
npm run test:engines
```

## License

This project is licensed under the [MIT License](LICENSE).

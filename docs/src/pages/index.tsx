import type { ReactNode } from 'react';
import clsx from 'clsx';
import Link from '@docusaurus/Link';
import Head from '@docusaurus/Head';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';

import styles from './index.module.css';

/* ---------- Hero ---------- */

function Hero({ version }: { version: string }) {
  return (
    <header className={styles.hero}>
      <div className="container">
        <div className={styles.heroInner}>
          <div>
            <span className={styles.heroBadge}>
              Open Source & Free · MIT License · v{version}
            </span>
            <Heading as="h1" className={styles.heroTitle}>
              Video Subtitles, Translation & Dubbing
              <br />
              <span className={styles.heroTitleAccent}>All-in-One Desktop Tool</span>
            </Heading>
            <p className={styles.heroSubtitle}>
              Video Dubbing packs the entire pipeline—Speech-to-Text → Subtitle Translation → Proofreading & Polishing → AI Dubbing →
              Hardsub & Muxing—into a single app. Process locally so your files never leave your machine,
              with batch jobs and GPU acceleration on Windows, macOS, and Linux.
            </p>
            <div className={styles.heroActions}>
              <Link
                className={clsx('button button--lg', styles.heroPrimaryBtn)}
                to="/download"
              >
                Download Free v{version}
              </Link>
              <Link
                className={clsx('button button--lg', styles.heroGhostBtn)}
                to="/intro/quickstart"
              >
                5-Min Quickstart →
              </Link>
            </div>
            <p className={styles.heroMeta}>
              Let every frame speak clearly ·{' '}
              <a
                href="https://github.com/rajkotpodman/video-dubbing"
                target="_blank"
                rel="noopener noreferrer"
              >
                GitHub Repository
              </a>
            </p>
          </div>
          <div className={styles.heroBrandMark}>
            <img
              src="/img/icon.png"
              alt="Video Dubbing Logo"
              loading="eager"
            />
          </div>
        </div>
      </div>
    </header>
  );
}

/* ---------- Pipeline ---------- */

const PIPELINE_STEPS = [
  { title: 'Transcribe', desc: '7 engine families turn speech into timestamped subtitles' },
  { title: 'Translate', desc: 'Free providers & LLMs with glossary support' },
  { title: 'Proofread', desc: 'Edit line by line alongside video with one-click AI polish' },
  { title: 'Dub', desc: 'Synthesize voice tracks with TTS or clone your own voice' },
  { title: 'Export', desc: 'Burn-in subtitles or soft-mux with WYSIWYG styling' },
];

function Pipeline() {
  return (
    <section className={styles.pipeline}>
      <div className="container">
        <div className={styles.sectionHeading}>
          <Heading as="h2">A 5-Step Pipeline Where Every Stage Works Standalone</Heading>
          <p>Chain them together for end-to-end production, or use each as a dedicated tool.</p>
        </div>
        <div className={styles.pipelineTrack}>
          {PIPELINE_STEPS.map((step, i) => (
            <>
              <div
                key={step.title}
                className={clsx('ss-card', styles.pipelineStep)}
              >
                <span className={styles.pipelineIndex}>{i + 1}</span>
                <h3>{step.title}</h3>
                <p>{step.desc}</p>
              </div>
              {i < PIPELINE_STEPS.length - 1 && (
                <span
                  key={`arrow-${i}`}
                  className={styles.pipelineArrow}
                  aria-hidden
                >
                  →
                </span>
              )}
            </>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ---------- Stats ---------- */

const STATS = [
  { value: '7', label: 'ASR Engine Types' },
  { value: '20', label: 'Translation Services' },
  { value: '8', label: 'Cloud ASR Providers' },
  { value: '3 OS', label: 'Win · Mac · Linux' },
  { value: '100%', label: 'Open Source · Free Workflow' },
];

function Stats() {
  return (
    <section className={styles.stats}>
      <div className="container">
        <div className={styles.statsGrid}>
          {STATS.map((s) => (
            <div key={s.label} className={styles.statItem}>
              <div className={styles.statValue}>{s.value}</div>
              <div className={styles.statLabel}>{s.label}</div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ---------- Features ---------- */

type FeatureBlock = {
  title: string;
  desc: string;
  bullets: string[];
  link: string;
  linkText: string;
  image?: string;
  alt?: string;
};

const FEATURES: FeatureBlock[] = [
  {
    title: 'Subtitle Generation: Multi-Engine Local Transcription',
    desc: 'Built-in whisper.cpp works out of the box, with faster-whisper, FunASR, Qwen3-ASR, and FireRedASR on demand—plus cloud ASR when you have no GPU.',
    bullets: [
      'Batch processing with GPU acceleration on NVIDIA / AMD / Intel / Apple Silicon',
      'FunASR and FireRedASR excel at Chinese speech recognition',
      'Fine-grained VAD timestamps for natural line breaks',
    ],
    link: '/features/subtitle-generation',
    linkText: 'Learn about subtitle generation',
  },
  {
    title: 'Subtitle Translation: Start Free, Scale with AI',
    desc: 'Built-in free translation works with zero setup; connect DeepSeek, Gemini, Ollama, and other LLMs with glossaries and alignment guards for accurate batch results.',
    bullets: [
      '20 translation services grouped by configuration status for instant switching',
      'Bilingual subtitle output with tunable batch concurrency',
      'Auto-injected global glossary keeps names and brands consistent',
    ],
    link: '/features/subtitle-translation',
    linkText: 'Learn about subtitle translation',
  },
  {
    title: 'Subtitle Proofreading: Line-by-Line Precision',
    desc: 'Click any subtitle line to jump the video and auto-save edits; undo/redo, find & replace, merge/split, and batch AI polishing are all built in.',
    bullets: [
      'Side-by-side video playback with fluid keyboard shortcuts',
      'Recover deleted lines and auto-backup before overwriting',
      'Full-transcript AI proofreading fixes typos and phrasing',
    ],
    link: '/features/proofreading',
    linkText: 'Learn about proofreading',
  },
  {
    title: 'AI Dubbing: Speak Any Language in Any Voice',
    desc: 'Synthesize speech line by line with automatic timeline alignment. Local engines run free offline, cloud voices deliver studio quality, and a short sample clones your own voice.',
    bullets: [
      'Local Kokoro / VITS offline & free, plus zero-config Edge TTS',
      'Three voice cloning options: ZipVoice, Volcengine, and ElevenLabs',
      'Adaptive pacing & gap borrowing keep dubbing synced without rushing',
    ],
    link: '/features/tts-dubbing',
    linkText: 'Learn about dubbing & cloning',
  },
  {
    title: 'Video Export: NLE-Grade Subtitle Burn-In',
    desc: 'Style presets, a 9-grid positioner, and live preview—switch between hardsub burn-in and soft-subtitle muxing in one click with hardware encoding.',
    bullets: [
      'WYSIWYG subtitle styling with savable custom presets',
      'Hardware encoding speeds up exports several-fold with auto CPU fallback',
      'Mix dubbed audio tracks directly into the final video',
    ],
    link: '/features/video-merge',
    linkText: 'Learn about video export',
  },
  {
    title: 'Online Video Download: From URL Straight to Subtitles',
    desc: 'Paste links from Bilibili, YouTube, and more—dual yt-dlp and lux engines cover 1,800+ sites, auto-matching official subtitles so you skip transcription when possible.',
    bullets: [
      'Batch paste with automatic URL extraction from mixed text',
      'Site cookies unlock HD streams and member-only content',
      'Send downloaded videos straight to transcription or translation',
    ],
    link: '/features/video-download',
    linkText: 'Learn about video download',
  },
];

function Features() {
  return (
    <section className={styles.features}>
      <div className="container">
        <div className={styles.sectionHeading}>
          <Heading as="h2">Six Modules Covering Every Stage of Subtitle Production</Heading>
        </div>
        {FEATURES.map((f, i) => (
          <div
            key={f.title}
            className={clsx(
              styles.featureRow,
              !f.image && styles.featureRowSingle,
              f.image && i % 2 === 1 && styles.featureRowReverse,
            )}
          >
            <div className={styles.featureText}>
              <Heading as="h3">{f.title}</Heading>
              <p>{f.desc}</p>
              <ul className={styles.featureBullets}>
                {f.bullets.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
              <Link className={styles.featureLink} to={f.link}>
                {f.linkText} →
              </Link>
            </div>
            {f.image && (
              <Link className={styles.featureShot} to={f.link} aria-label={f.alt}>
                <img src={f.image} alt={f.alt} loading="lazy" />
              </Link>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

/* ---------- Free Path ---------- */

const FREE_CELLS = [
  {
    step: 'Transcribe',
    plan: 'Local models like whisper.cpp / FunASR—download once, run offline',
  },
  {
    step: 'Translate',
    plan: 'Built-in free translators with multi-source fallback; optional local Ollama LLMs',
  },
  {
    step: 'Dub',
    plan: 'Offline Kokoro / VITS synthesis and free voice cloning with ZipVoice',
  },
  {
    step: 'Export',
    plan: 'Built-in ffmpeg local burn-in with no watermarks or duration limits',
  },
];

function FreePath() {
  return (
    <section className={styles.freePath}>
      <div className="container">
        <div className={styles.freeCard}>
          <div className={styles.freeCardHead}>
            <Heading as="h2">Run the Entire Pipeline at Zero Cost</Heading>
            <p>
              No API keys, no account sign-ups, and no local usage caps—cloud
              services are strictly optional upgrades.
            </p>
          </div>
          <div className={styles.freeGrid}>
            {FREE_CELLS.map((c) => (
              <div key={c.step} className={styles.freeCell}>
                <h4>
                  <span className="ss-pill ss-pill--green">Free</span>
                  {c.step}
                </h4>
                <p>{c.plan}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

/* ---------- CTA ---------- */

function CTA({ version }: { version: string }) {
  return (
    <section className={styles.cta}>
      <div className="container">
        <Heading as="h2">Start Your First Subtitle Task Now</Heading>
        <p>
          Get started in three steps: Install → Drop a file → Process. Docs,
          FAQs, and the community are here if you need help.
        </p>
        <div className={styles.ctaActions}>
          <Link
            className={clsx('button button--lg', styles.heroPrimaryBtn)}
            to="/download"
          >
            Download Video Dubbing v{version}
          </Link>
          <Link
            className={clsx('button button--lg', styles.heroGhostBtn)}
            to="/intro/introduction"
          >
            Read the Docs
          </Link>
        </div>
      </div>
    </section>
  );
}

/* ---------- Page ---------- */

export default function Home(): ReactNode {
  const { siteConfig } = useDocusaurusContext();
  const version = (siteConfig.customFields?.appVersion as string) ?? '';

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'Video Dubbing',
    alternateName: 'video-dubbing',
    applicationCategory: 'MultimediaApplication',
    operatingSystem: 'Windows, macOS, Linux',
    softwareVersion: version,
    description:
      'Free, open-source video subtitle tool: speech-to-text, subtitle translation, proofreading, AI dubbing & voice cloning, and subtitle burn-in in one privacy-first local app.',
    url: 'https://rajkotpodman.github.io/video-dubbing/',
    downloadUrl:
      'https://github.com/rajkotpodman/video-dubbing/releases/latest',
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'CNY',
    },
  };

  return (
    <Layout
      title="All-in-One Video Subtitling, Translation & AI Dubbing"
      description="Video Dubbing is free, open-source video subtitle software: generate subtitles locally, translate into multiple languages, dub with AI & voice cloning, and burn in subtitles with batch processing and GPU acceleration on Windows, macOS, and Linux."
    >
      <Head>
        <script type="application/ld+json">{JSON.stringify(jsonLd)}</script>
      </Head>
      <Hero version={version} />
      <main>
        <Pipeline />
        <Stats />
        <Features />
        <FreePath />
        <CTA version={version} />
      </main>
    </Layout>
  );
}

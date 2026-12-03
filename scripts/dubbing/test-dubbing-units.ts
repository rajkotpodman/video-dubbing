/**
 * Dubbing alignment engine pure logic unit tests (no Electron / no model dependencies).
 *
 * Covers the unit-testable parts of main/helpers/dubbing:
 *  - alignment: slot calculation (gap borrowing / media tail / overlap / zero length / empty file), duration estimation and calibration,
 *    four-tier ratio decision tree, recheck decision (resynthesis vs atempo vs overlong zero false negatives),
 *    final plan cursor walkthrough (defer / truncate / pad silence), mix mode track assignment, subtitle timeline
 *  - audioPipeline: buildAtempoChain chain decomposition, writePcmAsWav WAV header round-trip
 *  - service/tts pure utilities: azureUtils (SSML structure / escaping / rate conversion / endpoint assembly),
 *    elevenlabsTtsUtils (base normalization / speed clamp / body structure),
 *    volcengineTtsUtils (rate conversion / body structure / stream parsing / error classification)
 *
 * Run: npm run test:dubbing
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  computeSlots,
  estimateDurationMs,
  createCalibration,
  updateCalibration,
  calibratedEstimate,
  decideSpeedAction,
  recheckAfterSynthesis,
  buildAlignmentPlan,
  shiftedTimeline,
  DEFAULT_SPEECH_RATES,
  DEFAULT_TAIL_PADDING_MS,
  type AlignCue,
} from '../../main/helpers/dubbing/alignment';
import {
  buildAtempoChain,
  writePcmAsWav,
  readWavInfo,
} from '../../main/helpers/dubbing/audioPipeline';
import {
  escapeXml,
  azureLangFromVoice,
  speedToAzureProsodyRate,
  buildAzureSsml,
  buildAzureEndpoint,
  buildAzureVoicesListURL,
  mapAzureVoices,
  normalizeAzureHost,
} from '../../main/service/tts/azureUtils';
import {
  normalizeElevenLabsTtsBaseURL,
  buildElevenLabsTtsURL,
  buildElevenLabsVoicesURL,
  mapElevenLabsVoices,
  clampElevenLabsSpeed,
  buildElevenLabsBody,
} from '../../main/service/tts/elevenlabsTtsUtils';
import {
  buildVolcTtsHeaders,
  buildVolcTtsBody,
  speedToVolcSpeechRate,
  parseVolcTtsStream,
  volcTtsErrorHint,
} from '../../main/service/tts/volcengineTtsUtils';
import {
  ALIGN_ONESHOT_THRESHOLD,
  ALIGN_OVERLONG_THRESHOLD,
  DUBBING_GLOBAL_VOICE_ID,
  cueInheritsSpeaker,
  dubbingVoiceNeedsUpdate,
  missingDubbingSpeakerVoiceIds,
  primaryDubbingSpeakerId,
  resolveDubbingVoiceId,
  withDubbingGlobalSpeakerFallback,
  type DubbingSessionMeta,
} from '../../types/dubbing';
import {
  setDubbingSessionsRoot,
  getSessionDir,
  hashSubtitleContent,
  flushSessionMeta,
  readSessionMeta,
  deleteSessionData,
  resolvePersistedCue,
} from '../../main/helpers/dubbing/sessionStore';
import {
  parseTtsVoiceLabels,
  resolveTtsVoiceLabel,
} from '../../types/ttsProvider';
import {
  findDubbingProofreadDataFile,
  loadDubbingSpeakerMetadata,
} from '../../main/helpers/dubbing/speakerMetadata';
import {
  LEGACY_PROOFREAD_DIR,
  setProofreadDataRoot,
} from '../../main/helpers/proofreadDataStorage';
import { resolveTtsModelRequestForVoice } from '../../main/helpers/dubbing/ttsLanguageRules';
import {
  detectDubbingLanguage,
  dubbingSubtitleLanguage,
} from '../../main/helpers/dubbing/language';
import {
  normalizeTtsLanguage,
  resolveTtsLanguage,
  localTtsLanguageError,
} from '../../types/ttsLanguage';
import {
  dubbingInputKey,
  dubbingInputNeedsUpdate,
} from '../../main/helpers/dubbing/synthesisIdentity';
import { pipelineDubLanguage } from '../../main/helpers/pipeline/dubTextSource';
import {
  bilingualContentType,
  composeDisplayText,
  resolveDubbingScript,
} from '../../main/helpers/dubbing/bilingualScript';
import { layoutSubtitleColumns } from '../../main/helpers/subtitleLayout';
import { renderTemplate } from '../../main/helpers/template';
import { CONTENT_TEMPLATES } from '../../main/translate/constants';
import { prefixTextWithSpeakerNames } from '../../types/proofreadData';
import type { DubbingConfig } from '../../types/dubbing';
import type { ProofreadDataFileV2 } from '../../types/proofreadData';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    passed++;
  } else {
    failed++;
    console.error(`✗ ${name}\n    expected: ${e}\n    actual:   ${a}`);
  }
}

function ok(cond: boolean, name: string): void {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error(`✗ ${name}`);
  }
}

// Language provenance, conservative detection and artifact compatibility.
{
  eq(normalizeTtsLanguage('en_GB'), 'en-GB', 'locale: preserve region');
  eq(normalizeTtsLanguage('zh-hant'), 'zh-Hant', 'locale: preserve script');
  eq(normalizeTtsLanguage('auto'), undefined, 'locale: auto is not a language');
  eq(normalizeTtsLanguage(' AUTO '), undefined, 'locale: trim auto');
  eq(
    normalizeTtsLanguage('not valid'),
    undefined,
    'locale: reject malformed tags',
  );
  eq(
    resolveTtsLanguage({
      language: 'en-GB',
      subtitleLanguage: 'zh',
      voiceLanguage: 'zh',
    }),
    'en-GB',
    'language: explicit wins',
  );
  eq(
    resolveTtsLanguage({
      language: 'auto',
      subtitleLanguage: 'zh',
      detectedLanguage: 'en',
      voiceLanguage: 'en',
    }),
    'zh',
    'language: subtitle metadata wins',
  );
  eq(
    resolveTtsLanguage({ detectedLanguage: 'fr', voiceLanguage: 'en' }),
    'fr',
    'language: foreign text is not English',
  );
  eq(
    resolveTtsLanguage({ voiceLanguage: 'zh' }),
    'zh',
    'language: numeric-only subtitle uses voice fallback',
  );
  eq(resolveTtsLanguage({}), undefined, 'language: unknown remains unknown');
  eq(
    detectDubbingLanguage('90%\n2026\n12345'),
    undefined,
    'detection: numbers have no language',
  );
  eq(detectDubbingLanguage('Hi'), undefined, 'detection: too short');
  eq(
    detectDubbingLanguage('The project is 90% complete, Xiao Ming.'),
    'en',
    'detection: Chinese name does not change English sentence',
  );
  eq(
    detectDubbingLanguage('\u8fd9\u662f\u4e00\u6761\u4e2d\u6587\u5b57\u5e55\uff0c\u6211\u4eec\u5df2\u7ecf\u5b8c\u6210\u4e86\u6574\u4e2a\u9879\u76ee\u3002'),
    'zh',
    'detection: Chinese',
  );
  eq(
    detectDubbingLanguage('\u3053\u308C\u306FJapanese\u306Esubtitles\u3067\u3059\u3002price\u306F1500yen\u3067\u3059\u3002'),
    'ja',
    'detection: Japanese is not Chinese',
  );
  eq(
    detectDubbingLanguage(
      'Bonjour, nous avons terminé le travail et nous reviendrons demain pour continuer le projet.',
    ),
    'fr',
    'detection: French is not English',
  );
  eq(
    pipelineDubLanguage({
      taskType: 'generateAndTranslate',
      translateProvider: 'p',
      sourceLanguage: 'en',
      targetLanguage: 'zh-Hant',
    }),
    'zh-Hant',
    'pipeline: translated text inherits target',
  );
  eq(
    pipelineDubLanguage({
      taskType: 'generateOnly',
      sourceLanguage: 'en-GB',
      targetLanguage: 'zh',
    }),
    'en-GB',
    'pipeline: original text ignores target',
  );
  eq(
    pipelineDubLanguage({
      taskType: 'translateOnly',
      translateProvider: '-1',
      sourceLanguage: 'auto',
      targetLanguage: 'zh',
    }),
    undefined,
    'pipeline: disabled translation and auto source need detection',
  );
  eq(
    localTtsLanguageError('vits-zh-aishell3', 'en'),
    'en',
    'VITS: reject unsupported language',
  );
  eq(
    localTtsLanguageError('kokoro-multi-lang-v1_1', 'ja'),
    'ja',
    'Kokoro: reject unsupported language',
  );
  eq(
    localTtsLanguageError('zipvoice-distill-zh-en', 'en-GB'),
    undefined,
    'ZipVoice: accept English regional locale',
  );

  const config: DubbingConfig = {
    engine: { kind: 'local', modelId: 'kokoro-multi-lang-v1_1' },
    voice: '0',
    globalSpeed: 1,
    background: 'mute',
    output: 'audioOnly',
  };
  const key = dubbingInputKey(config, '0', '90%', 'en-GB');
  eq(
    dubbingInputKey({ ...config, cloneQuality: 'high' }, '0', '90%', 'en-GB'),
    key,
    'identity: irrelevant clone quality does not invalidate Kokoro',
  );
  eq(
    dubbingInputKey(config, '0', '90%', 'en_GB'),
    key,
    'identity: canonical locales reuse audio',
  );
  ok(
    key !== dubbingInputKey(config, '0', '90%', 'zh'),
    'identity: same text/voice changed language invalidates',
  );
  ok(
    key !== dubbingInputKey(config, '0', '80%', 'en-GB'),
    'identity: edited text invalidates',
  );
  eq(
    dubbingInputNeedsUpdate(key, key, config),
    false,
    'identity: unchanged input reuses',
  );
  eq(
    dubbingInputNeedsUpdate(undefined, key, config),
    true,
    'identity: legacy local audio requires regeneration',
  );
  eq(
    dubbingInputNeedsUpdate('old-rule-key', key, config),
    true,
    'identity: rule changes invalidate',
  );
  const cloud: DubbingConfig = {
    ...config,
    engine: { kind: 'cloud', providerId: 'p' },
  };
  eq(
    dubbingInputNeedsUpdate(undefined, key, cloud),
    true,
    'identity: legacy cloud alignment must be regenerated without deleting the WAV',
  );
  eq(
    dubbingInputNeedsUpdate(undefined, key, { ...cloud, language: 'zh' }),
    true,
    'identity: explicit language invalidates legacy cloud audio',
  );

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dubbing-language-'));
  try {
    const sidecar = path.join(temp, 'meta.json');
    const source = path.join(temp, 'source.srt');
    const target = path.join(temp, 'target.srt');
    fs.writeFileSync(
      sidecar,
      JSON.stringify({
        version: 2,
        speakers: [],
        cues: [],
        meta: {
          sourceFile: source,
          targetFile: target,
          sourceLanguage: 'en-GB',
          targetLanguage: 'zh-Hant',
        },
      }),
    );
    eq(
      dubbingSubtitleLanguage(source, sidecar),
      'en-GB',
      'metadata: source path selects source language',
    );
    eq(
      dubbingSubtitleLanguage(target, sidecar),
      'zh-Hant',
      'metadata: target path selects target language',
    );
    eq(
      dubbingSubtitleLanguage(path.join(temp, 'unrelated.srt'), sidecar),
      undefined,
      'metadata: explicit sidecar does not assign unrelated text its target language',
    );
    eq(
      dubbingSubtitleLanguage(path.join(temp, 'movie.pt-BR.srt')),
      'pt-BR',
      'metadata: filename preserves region',
    );
    eq(
      dubbingSubtitleLanguage(path.join(temp, 'movie.foo.srt')),
      undefined,
      'metadata: ordinary filename suffix is not a language',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// ── Kokoro multi-voice: English sid does not load Chinese digits FST (issue #426) ──────────────

{
  const kokoro = {
    id: 'kokoro-multi-lang-v1_1',
    defaultVoiceId: '10',
    voices: [
      { id: '0', lang: 'en' as const },
      { id: '1', lang: 'en' as const },
      { id: '2', lang: 'en' as const },
      { id: '10', lang: 'zh' as const },
    ],
  };
  const baseModel = {
    modelType: 'kokoro',
    ruleFsts:
      '/models/kokoro/phone-zh.fst,/models/kokoro/date-zh.fst,/models/kokoro/number-zh.fst',
  };

  for (const voiceId of ['0', '1', '2']) {
    const englishModel = resolveTtsModelRequestForVoice(
      kokoro,
      baseModel,
      voiceId,
    );
    eq(
      englishModel.ruleFsts,
      undefined,
      `kokoro: English timbre ${voiceId} Do not load Chinese digits FST`,
    );
  }

  eq(
    resolveTtsModelRequestForVoice(kokoro, baseModel, '10').ruleFsts,
    baseModel.ruleFsts,
    'kokoro: Chinese sounds continue to load Chinese numbers FST',
  );
  eq(
    resolveTtsModelRequestForVoice(kokoro, baseModel, 'missing').ruleFsts,
    baseModel.ruleFsts,
    'kokoro: Unknown timbres fall back to the default Chinese timbres',
  );
  ok(Boolean(baseModel.ruleFsts), 'kokoro: Language adaptation does not modify the basic model request');

  const vits = {
    id: 'vits-zh-aishell3',
    defaultVoiceId: '0',
    voices: [{ id: '0', lang: 'zh' as const }],
  };
  eq(
    resolveTtsModelRequestForVoice(kokoro, baseModel, '10', 'en-GB').ruleFsts,
    undefined,
    'Kokoro: speech language overrides voice language',
  );
  eq(
    resolveTtsModelRequestForVoice(kokoro, baseModel, '0', 'zh-Hant').ruleFsts,
    baseModel.ruleFsts,
    'Kokoro: Chinese text keeps Chinese FST with English voice',
  );
  const vitsModel = { modelType: 'vits', ruleFsts: '/models/vits/number.fst' };
  eq(
    resolveTtsModelRequestForVoice(vits, vitsModel, '0').ruleFsts,
    vitsModel.ruleFsts,
    'vits: Not Kokoro The model is not affected',
  );
}

function cue(
  index: number,
  startMs: number,
  endMs: number,
  text = 'x',
): AlignCue {
  return { index, startMs, endMs, text };
}

// ── computeSlots: gap borrowing / media tail / overlap / zero length / empty file ─────────────────────

{
  // gap borrowing: A 1000–3000, B start 5000 → A slot 4000 (2s subtitles + 2s gap)
  const slots = computeSlots([cue(0, 1000, 3000), cue(1, 5000, 7000)], {
    mediaDurationMs: 10000,
  });
  eq(slots[0].slotMs, 2000, 'slots: The original subtitle interval does not automatically borrow white space');
  eq(slots[0].availableGapMs, 2000, 'slots: Explicitly borrow available whitespace');
  eq(slots[0].overlapNext, false, 'slots: No overlap, no marking');
  // Media tail: media duration 10000 − start 5000 = 5000
  eq(slots[1].slotMs, 2000, 'slots: The last article still uses the original subtitle time window');
  eq(slots[1].availableGapMs, 3000, 'slots: Known media tails can be explicitly borrowed');
}

{
  // No media duration on the last cue: own duration + tail margin
  const slots = computeSlots([cue(0, 0, 2000)]);
  eq(
    slots[0].slotMs,
    2000 + DEFAULT_TAIL_PADDING_MS,
    'slots: No assumed white space is added at the end of unknown media',
  );
}

{
  // overlap: A 0–5000, B 3000–8000 → A not squeezed (slot=own 5000), mark overlapNext
  const slots = computeSlots([cue(0, 0, 5000), cue(1, 3000, 8000)], {
    mediaDurationMs: 10000,
  });
  eq(slots[0].slotMs, 5000, 'slots: When overlapping, this slot will fall back to its own duration.(No squeezing)');
  eq(slots[0].overlapNext, true, 'slots: Overlap mark on front strip');
  eq(slots[1].slotMs, 5000, 'slots: The overlapping bars retain the original time window');
}

{
  // Zero-length cue: slot = window to next cue start
  const slots = computeSlots([cue(0, 1000, 1000), cue(1, 2000, 3000)], {
    mediaDurationMs: 5000,
  });
  eq(slots[0].slotMs, 0, 'slots: Zero length cue Do not automatically borrow subsequent windows');
  // Completely the same engraving and zero length + There are long strips:The window is 0,fall back on itself 0
  const slots2 = computeSlots([cue(0, 1000, 1000), cue(1, 1000, 3000)], {
    mediaDurationMs: 5000,
  });
  eq(slots2[0].slotMs, 0, 'slots: At the same time, the zero-length slot is 0(The decision tree determines that it is too long.)');
}

{
  // Empty files and out-of-order input
  eq(computeSlots([]), [], 'slots: Empty input and output empty planning');
  const slots = computeSlots([cue(1, 5000, 6000), cue(0, 1000, 2000)], {
    mediaDurationMs: 8000,
  });
  eq(
    slots.map((s) => s.index),
    [0, 1],
    'slots: Output button startMs sort',
  );
}

// ── estimateDurationMs / Calibration ────────────────────────────────────────────────

{
  // 30 a CJK word ≈ 30/4.1 s;60 latin characters ≈ 60/17.3 s;Mix and add
  const zh = '\u4f60'.repeat(30);
  const en = 'a'.repeat(60);
  eq(
    estimateDurationMs(zh),
    Math.round((30 / 4.1) * 1000),
    'estimate: Pure Chinese button cjk benchmark',
  );
  eq(
    estimateDurationMs(en),
    Math.round((60 / 17.3) * 1000),
    'estimate: Pure English button latin benchmark',
  );
  eq(
    estimateDurationMs(zh + ' ' + en),
    Math.round((30 / 4.1 + 60 / 17.3) * 1000),
    'estimate: Mixed rows, separate conversions and additions(Blank spaces are not counted)',
  );
  eq(estimateDurationMs(''), 0, 'estimate: Empty text is 0');
  ok(
    DEFAULT_SPEECH_RATES.cjkCharsPerSec === 4.1,
    'estimate: zh The benchmark comes from actual measurement 4.1 word/s',
  );
}

{
  // Calibration:Insufficient sample as is;Press after sufficient amount ΣActual measurement/ΣEstimate Correction
  let cal = createCalibration();
  eq(calibratedEstimate(1000, cal), 1000, 'calibration: Return without sample');
  cal = updateCalibration(cal, 4000, 5000); // Actual measurement is longer than expected 25%
  eq(calibratedEstimate(1000, cal), 1250, 'calibration: Amplify after sufficient sample size 25%');
  cal = updateCalibration(cal, 4000, 3000);
  eq(calibratedEstimate(1000, cal), 1000, 'calibration: two-way sample regression 1.0');
}

// Estimates never change the requested speech speed, including native/SSML.

{
  // ≤1.0:original speed
  eq(
    decideSpeedAction(900, 1000, 'native'),
    { preSpeed: 1, needsRecheck: true, estimatedOverlong: false, ratio: 0.9 },
    'decide: Even if it is estimated to be available, it still needs to be tested',
  );
  // (1.0, 1.15]:Pre-control is in place once
  const d2 = decideSpeedAction(1100, 1000, 'native');
  eq(
    [d2.preSpeed, d2.needsRecheck, d2.estimatedOverlong],
    [1, true, false],
    "decide: ratio≤1.15 Keep the user's speaking speed and wait for the actual test",
  );
  // (1.15, 1.5]:Pre-control + Retest
  const d3 = decideSpeedAction(1400, 1000, 'native');
  eq(
    [d3.preSpeed, d3.needsRecheck, d3.estimatedOverlong],
    [1, true, true],
    'decide: ratio=1.4 Over-limit candidates but no automatic speed-up',
  );
  // >1.5:Too long candidate,Pre-control capping red line
  const d4 = decideSpeedAction(2000, 1000, 'native');
  eq(
    [d4.preSpeed, d4.needsRecheck, d4.estimatedOverlong],
    [1, true, true],
    'decide: Even if the limit is exceeded by a large amount, the speed will still not increase automatically.',
  );
  // The boundary value is exactly on the threshold
  eq(
    decideSpeedAction(1150, 1000, 'native').needsRecheck,
    true,
    'decide: ratio=1.15 Must be measured',
  );
  eq(
    decideSpeedAction(1500, 1000, 'native').estimatedOverlong,
    true,
    'decide: ratio=1.5 is too long a candidate',
  );
}

{
  // speedControl='none':No pre-control,All super slots are always at the original speed.+Retest
  const d = decideSpeedAction(1300, 1000, 'none');
  eq(
    [d.preSpeed, d.needsRecheck],
    [1, true],
    'decide: none Engine original speed synthetic walking retest atempo',
  );
  // zero slot(Same engraving and zero length):The sentence is too long
  ok(
    decideSpeedAction(500, 0, 'native').estimatedOverlong,
    'decide: Zero slot is judged to be too long(Zero false negatives)',
  );
  // empty text:Silent row,No action
  eq(
    decideSpeedAction(0, 1000, 'native').ratio,
    0,
    'decide: empty text ratio=0 original speed',
  );
  ok(ALIGN_ONESHOT_THRESHOLD === 1.15, 'decide: Once in place threshold 1.15');
}

// ── recheckAfterSynthesis:Retest decision ─────────────────────────────────────────

{
  // drop trough:fill silence
  eq(
    recheckAfterSynthesis(900, 1000, 1, { canResynthesize: true }),
    { type: 'fit', padMs: 100 },
    'recheck: Drop groove supplement mute',
  );
  const r = recheckAfterSynthesis(1150, 1000, 1, { canResynthesize: true });
  eq(r, { type: 'atempo', factor: 1.15 }, 'recheck: Just right15%Use pitch-maintaining compression');
  // It has been resynthesized and still exceeds:No more iteration,turn atempo(Guaranteed termination)
  eq(
    recheckAfterSynthesis(1100, 1000, 1, {
      canResynthesize: true,
      alreadyResynthesized: true,
    }),
    { type: 'atempo', factor: 1.1 },
    'recheck: Still super-rotating after re-forming once atempo',
  );
  // Cloud:atempo residual magnification
  eq(
    recheckAfterSynthesis(1100, 1000, 1, { canResynthesize: false }),
    { type: 'atempo', factor: 1.1 },
    'recheck: Cloud super slot atempo',
  );
  // Comprehensive magnification exceeds the red line:too long(Zero false negatives)——1.4(Used)×1.2(remnants)=1.68>1.5
  const o = recheckAfterSynthesis(1200, 1000, 1.4, { canResynthesize: true });
  ok(
    o.type === 'overlong' && Math.abs((o as any).requiredFactor - 1.68) < 1e-9,
    'recheck: The comprehensive magnification exceeds the red line and is judged to be too long',
  );
  // zero slot:too long
  ok(
    recheckAfterSynthesis(500, 0, 1, { canResynthesize: true }).type ===
      'overlong',
    'recheck: Zero slot is judged to be too long',
  );
  // Silent row:fit
  eq(
    recheckAfterSynthesis(0, 1000, 1, { canResynthesize: true }),
    { type: 'fit', padMs: 1000 },
    'recheck: Empty audio is treated as a drop slot',
  );
  eq(ALIGN_OVERLONG_THRESHOLD, 1.15, 'recheck: Automatic compression hard cap15%');
  eq(
    recheckAfterSynthesis(1151, 1000, 1, { canResynthesize: true }).type,
    'overlong',
    'recheck: over the border1msNo automatic compression',
  );
  eq(
    recheckAfterSynthesis(1001, 1000, 1, { canResynthesize: false }).type,
    'atempo',
    'recheck: Even if the limit is exceeded slightly, it cannot be cut off silently.',
  );
}

{
  const list = [
    cue(0, 0, 5000),
    cue(1, 1000, 2000),
    cue(2, 3000, 4000),
    cue(3, 8000, 9000),
  ];
  const slots = computeSlots(list.reverse());
  eq(
    slots.map((slot) => slot.availableGapMs),
    [3000, 0, 0, 0],
    "gap: Unordered nested intervals do not treat other characters' speech as blank",
  );
  const borrowed = computeSlots([
    { ...cue(0, 0, 2000), borrowedMs: 800 },
    cue(1, 4000, 5000),
  ]);
  eq(borrowed[0].slotMs, 2800, 'gap: Only explicit borrowing increases the time window');
  eq(
    computeSlots([
      { ...cue(0, 0, 2000), borrowedMs: 2500 },
      cue(1, 4000, 5000),
    ])[0].slotMs,
    2000,
    'gap: Invalid borrowing does not extend to later texts',
  );
  eq(
    computeSlots([cue(0, 0, 2000), cue(1, 2000, 3000)])[0].availableGapMs,
    0,
    'gap: No blank spaces on adjacent lines',
  );
  eq(
    computeSlots([cue(0, 0, 2000)], { mediaDurationMs: 1800 })[0].slotMs,
    1800,
    "gap: Don't go past the end of the media",
  );
}

// ── buildAlignmentPlan:cursor Walkthrough ─────────────────────────────────────────

{
  // Normal two:anchoring element start,Shorter than slot fill silence
  const cues = [cue(0, 1000, 3000), cue(1, 5000, 7000)];
  const slots = computeSlots(cues, { mediaDurationMs: 10000 });
  const plan = buildAlignmentPlan(
    [
      {
        index: 0,
        startMs: 1000,
        durationMs: 1500,
        action: { type: 'none' },
        overlong: false,
      },
      {
        index: 1,
        startMs: 5000,
        durationMs: 2000,
        action: { type: 'none' },
        overlong: false,
      },
    ],
    slots,
    { overflow: 'truncate' },
  );
  eq(
    plan.items.map((i) => [i.targetStartMs, i.durationMs, i.padMs]),
    [
      [1000, 1500, 500],
      [5000, 2000, 0],
    ],
    'plan: normal row anchor start,fill silence=slot-duration',
  );
  eq(plan.overlongIndexes, [], 'plan: No long lists');
  eq(plan.overlapIndexes, [], 'plan: No overlapping lists');
}

{
  // truncate:super slot cutoff,The timeline does not drift
  const cues = [cue(0, 0, 2000), cue(1, 2000, 4000)];
  const slots = computeSlots(cues, { mediaDurationMs: 6000 });
  const plan = buildAlignmentPlan(
    [
      {
        index: 0,
        startMs: 0,
        durationMs: 2500,
        action: { type: 'none' },
        overlong: true,
      },
      {
        index: 1,
        startMs: 2000,
        durationMs: 1000,
        action: { type: 'none' },
        overlong: false,
      },
    ],
    slots,
    { overflow: 'truncate' },
  );
  eq(
    plan.items.map((i) => [i.targetStartMs, i.durationMs]),
    [
      [0, 2000],
      [2000, 1000],
    ],
    'plan: truncate Truncate to slot,The back strip is not affected',
  );
  eq(plan.overlongIndexes, [0], 'plan: Too long travel list(User did not accept)');
}

{
  // shift:Super slot extension rear strip,overlapping markers
  const cues = [cue(0, 0, 2000), cue(1, 2000, 4000)];
  const slots = computeSlots(cues, { mediaDurationMs: 6000 });
  const plan = buildAlignmentPlan(
    [
      {
        index: 0,
        startMs: 0,
        durationMs: 2500,
        action: { type: 'none' },
        overlong: false,
      },
      {
        index: 1,
        startMs: 2000,
        durationMs: 1000,
        action: { type: 'none' },
        overlong: false,
      },
    ],
    slots,
    { overflow: 'shift' },
  );
  eq(
    plan.items.map((i) => [i.targetStartMs, i.durationMs]),
    [
      [0, 2500],
      [2500, 1000],
    ],
    'plan: shift Modal back-end extension',
  );
  eq(plan.overlapIndexes, [1], 'plan: Delayed travel overlap list');
  // Subtitles
  eq(
    shiftedTimeline(plan),
    [
      { index: 0, startMs: 0, endMs: 2500 },
      { index: 1, startMs: 2500, endMs: 3500 },
    ],
    'plan: Extended subtitle timeline to reflect actual occupancy',
  );
}

{
  // overlap cue:A 0–5000 with B 3000–8000,B press A Actual end postponed
  const cues = [cue(0, 0, 5000), cue(1, 3000, 8000)];
  const slots = computeSlots(cues, { mediaDurationMs: 10000 });
  const plan = buildAlignmentPlan(
    [
      {
        index: 0,
        startMs: 0,
        durationMs: 4800,
        action: { type: 'none' },
        overlong: false,
      },
      {
        index: 1,
        startMs: 3000,
        durationMs: 4000,
        action: { type: 'none' },
        overlong: false,
      },
    ],
    slots,
    { overflow: 'truncate' },
  );
  eq(
    plan.items.map((i) => [i.targetStartMs, i.durationMs]),
    [
      [0, 4800],
      [4800, 4000],
    ],
    "plan: The overlapping subsequent bar is postponed to the actual end of the previous bar,Don't crash",
  );
  eq(
    plan.overlapIndexes,
    [0, 1],
    'plan: Both overlapping parties are included in the list(Previous article mark+The back article was postponed)',
  );
}

{
  // Empty input
  const plan = buildAlignmentPlan([], [], { overflow: 'truncate' });
  eq(
    plan,
    { items: [], overlongIndexes: [], overlapIndexes: [] },
    'plan: Empty file output empty planning',
  );
}

// ── buildAlignmentPlan:mix Mode track assignment ─────────────────────────────────────

{
  // Overlapping pair: A 0–5000 with B 3000–8000, mix gives each its own track, anchored at start
  const cues = [cue(0, 0, 5000), cue(1, 3000, 8000)];
  const slots = computeSlots(cues, { mediaDurationMs: 10000 });
  const finals = [
    {
      index: 0,
      startMs: 0,
      durationMs: 4800,
      action: { type: 'none' as const },
      overlong: false,
    },
    {
      index: 1,
      startMs: 3000,
      durationMs: 4000,
      action: { type: 'none' as const },
      overlong: false,
    },
  ];
  const plan = buildAlignmentPlan(finals, slots, {
    overflow: 'truncate',
    overlapMode: 'mix',
  });
  eq(
    plan.items.map((i) => [i.targetStartMs, i.lane]),
    [
      [0, 0],
      [3000, 1],
    ],
    'mix: overlapping row split anchor start,mutually exclusive',
  );
  eq(plan.overlapIndexes, [0], 'mix: Overlapping alarms are still there(preceding article overlapNext)');
  // Same input in shift mode: later cue postponed, single track (regression)
  const shiftPlan = buildAlignmentPlan(finals, slots, {
    overflow: 'truncate',
    overlapMode: 'shift',
  });
  eq(
    shiftPlan.items.map((i) => [i.targetStartMs, i.lane]),
    [
      [0, 0],
      [4800, 0],
    ],
    'mix Return: shift Mode is still pressed start smooth and constant orbit 0',
  );
}

{
  // three rows overlapping each other:Each has its own track;Subsequent rows without overlapping fall back to the track 0
  const cues = [
    cue(0, 0, 6000),
    cue(1, 1000, 7000),
    cue(2, 2000, 8000),
    cue(3, 9000, 10000),
  ];
  const slots = computeSlots(cues, { mediaDurationMs: 12000 });
  const finals = cues.map((c) => ({
    index: c.index,
    startMs: c.startMs,
    durationMs: 800,
    action: { type: 'none' as const },
    overlong: false,
  }));
  const plan = buildAlignmentPlan(finals, slots, {
    overflow: 'truncate',
    overlapMode: 'mix',
  });
  eq(
    plan.items.map((i) => i.lane),
    [0, 1, 2, 0],
    'mix: Three rows overlap each other and occupy three tracks,Return to track after staggering 0(Greedy minimum number)',
  );
  eq(
    plan.items.map((i) => i.targetStartMs),
    [0, 1000, 2000, 9000],
    'mix: All anchors start',
  );
}

{
  // No overlapping subtitles:mix with shift output equivalent(Contains overflow shift Overflow is still delayed within the track)
  const cues = [cue(0, 0, 2000), cue(1, 2000, 4000)];
  const slots = computeSlots(cues, { mediaDurationMs: 6000 });
  const finals = [
    {
      index: 0,
      startMs: 0,
      durationMs: 2500, // overflow slot(2000)
      action: { type: 'none' as const },
      overlong: false,
    },
    {
      index: 1,
      startMs: 2000,
      durationMs: 1000,
      action: { type: 'none' as const },
      overlong: false,
    },
  ];
  const mixPlan = buildAlignmentPlan(finals, slots, {
    overflow: 'shift',
    overlapMode: 'mix',
  });
  const shiftPlan = buildAlignmentPlan(finals, slots, {
    overflow: 'shift',
    overlapMode: 'shift',
  });
  eq(mixPlan, shiftPlan, 'mix: The planning of the two modes without overlapping subtitles is completely equivalent(Overflow is deferred and resolved in the same track)');
  eq(
    mixPlan.items.map((i) => [i.targetStartMs, i.lane]),
    [
      [0, 0],
      [2500, 0],
    ],
    'mix: Synth overflow does not open new track(Track allocation is based on the original subtitle interval)',
  );
}

// ── buildAtempoChain(audioPipeline Pure function part)──────────────────────────────

{
  eq(buildAtempoChain(1.3), [1.3], 'atempo: Single level within the interval');
  eq(buildAtempoChain(3), [2, 1.5], 'atempo: 3x chain 2.0×1.5');
  eq(buildAtempoChain(5), [2, 2, 1.25], 'atempo: 5x chain 2×2×1.25');
  eq(buildAtempoChain(0.4), [0.5, 0.8], 'atempo: slow play 0.4 chain 0.5×0.8');
  eq(buildAtempoChain(1), [1], 'atempo: 1.0 Keep single level(Explicit no shifting)');
  let threw = false;
  try {
    buildAtempoChain(0);
  } catch {
    threw = true;
  }
  ok(threw, 'atempo: Illegal ratio error');
}

// ── writePcmAsWav:naked PCM Round trip to Baotou(ElevenLabs Zero transcoding placement)────────────────────

{
  const tmp = path.join(os.tmpdir(), `smartsub-test-pcm-${Date.now()}.wav`);
  try {
    // 1 seconds 24kHz 16-bit mono = 48000 Bytes
    const pcm = Buffer.alloc(48000);
    const durationMs = writePcmAsWav(pcm, 24000, tmp);
    eq(durationMs, 1000, 'pcmWav: Return duration converted in bytes');
    const info = readWavInfo(tmp);
    eq(
      [info.sampleRate, info.channels, info.bitsPerSample, info.durationMs],
      [24000, 1, 16, 1000],
      'pcmWav: readWavInfo Consistent round trip',
    );
    // odd byte:Truncate 16-bit Alignment
    const odd = writePcmAsWav(Buffer.alloc(3), 24000, tmp);
    eq(readWavInfo(tmp).dataBytes, 2, 'pcmWav: Odd byte truncation and alignment');
    ok(odd === 0, 'pcmWav: Insufficient 1ms The duration is rounded up to 0');
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

// ── azureUtils:SSML structure / escape / rate Convert / endpoint splicing ──────────────────────

{
  eq(
    escapeXml(`a&b<c>"d'`),
    'a&amp;b&lt;c&gt;&quot;d&apos;',
    'azure: XML five character escape',
  );
  eq(
    azureLangFromVoice('zh-CN-XiaoxiaoNeural'),
    'zh-CN',
    'azure: voice name derivation lang',
  );
  eq(
    azureLangFromVoice('yue-CN-XiaoMinNeural'),
    'yue-CN',
    'azure: Three-letter language prefix',
  );
  eq(azureLangFromVoice('weird'), 'en-US', 'azure: Unconventional naming fallback en-US');

  eq(speedToAzureProsodyRate(1), null, 'azure: speed=1 Omit prosody');
  eq(speedToAzureProsodyRate(undefined), null, 'azure: Default speed Omit');
  eq(speedToAzureProsodyRate(1.004), null, 'azure: Convert 0% Omit');
  eq(speedToAzureProsodyRate(1.3), '+30%', 'azure: Acceleration conversion positive percentage');
  eq(speedToAzureProsodyRate(0.8), '-20%', 'azure: Deceleration conversion negative percentage');
  eq(speedToAzureProsodyRate(3), '+100%', 'azure: clamp upper bound 2.0');
  eq(speedToAzureProsodyRate(0.2), '-50%', 'azure: clamp Nether 0.5');

  const ssml = buildAzureSsml('Hi & bye', 'en-US-AriaNeural', 1.2);
  ok(
    ssml.includes('<prosody rate="+20%">Hi &amp; bye</prosody>') &&
      ssml.includes('xml:lang="en-US"') &&
      ssml.includes('<voice name="en-US-AriaNeural">'),
    'azure: SSML Contains escaped text and prosody package',
  );
  ok(
    !buildAzureSsml('hello', 'zh-CN-XiaoxiaoNeural', 1).includes('<prosody'),
    'azure: original speed SSML None prosody element(Provincial billing characters)',
  );

  eq(
    buildAzureEndpoint('eastasia'),
    'https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1',
    'azure: region Splice default endpoint',
  );
  eq(
    buildAzureEndpoint('eastasia', 'https://chinaeast2.tts.speech.azure.cn'),
    'https://chinaeast2.tts.speech.azure.cn/cognitiveservices/v1',
    'azure: endpoint Cover and complete paths',
  );
  eq(
    buildAzureEndpoint(undefined, 'https://x.azure.cn/cognitiveservices/v1/'),
    'https://x.azure.cn/cognitiveservices/v1',
    'azure: endpoint Already included paths are not appended repeatedly.',
  );
  // portal "endpoint" domain name (Cognitive Services Common Domain) automatically rewritten to TTS domain name
  eq(
    normalizeAzureHost('eastus.api.cognitive.microsoft.com'),
    'eastus.tts.speech.microsoft.com',
    'azure: Portal endpoint domain name rewriting(International Cloud)',
  );
  eq(
    normalizeAzureHost('chinaeast2.api.cognitive.azure.cn'),
    'chinaeast2.tts.speech.azure.cn',
    'azure: Portal endpoint domain name rewriting(21V Sovereign Cloud)',
  );
  eq(
    normalizeAzureHost('eastus.tts.speech.microsoft.com'),
    'eastus.tts.speech.microsoft.com',
    'azure: TTS The domain name is retained as is',
  );
  eq(
    buildAzureEndpoint(
      undefined,
      'https://eastus.api.cognitive.microsoft.com/',
    ),
    'https://eastus.tts.speech.microsoft.com/cognitiveservices/v1',
    'azure: Copying the portal endpoint also spells out the correct synthetic endpoint',
  );
  let threw = false;
  try {
    buildAzureEndpoint(undefined, undefined);
  } catch {
    threw = true;
  }
  ok(threw, 'azure: None region and none endpoint throw error');

  // voices/list Endpoint and response mapping
  eq(
    buildAzureVoicesListURL('eastus'),
    'https://eastus.tts.speech.microsoft.com/cognitiveservices/voices/list',
    'azure: voices/list Endpoint and synthetic homology',
  );
  eq(
    mapAzureVoices([
      {
        ShortName: 'zh-CN-XiaoxiaoNeural',
        LocalName: 'Xiaoxiao',
        Locale: 'zh-CN',
      },
      { ShortName: 'en-US-GuyNeural', DisplayName: 'Guy' },
      { LocalName: 'NoId' },
    ]),
    [
      { id: 'zh-CN-XiaoxiaoNeural', name: 'Xiaoxiao (zh-CN)', lang: 'zh-CN' },
      { id: 'en-US-GuyNeural', name: 'Guy' },
    ],
    'azure: voices/list mapping (LocalName+locale, DisplayName fallback, missing id skipped)',
  );
  eq(mapAzureVoices({}), [], 'azure: Non-array response returns empty');
  eq(
    mapAzureVoices([
      {
        ShortName: 'declared',
        Gender: 'Female',
        Locale: 'en_US',
        StyleList: ['newscast', 'narration-professional'],
      },
    ]),
    [
      {
        id: 'declared',
        name: 'declared',
        lang: 'en-US',
        gender: 'female',
        styles: ['news', 'story'],
      },
    ],
    'azure: declared voice metadata is normalized and retained',
  );
}

// ── elevenlabsTtsUtils:base Standardize / speed clamp / body structure ────────────────

{
  eq(
    normalizeElevenLabsTtsBaseURL(undefined),
    'https://api.elevenlabs.io/v1',
    'eleven: empty base Fallback official endpoint',
  );
  eq(
    normalizeElevenLabsTtsBaseURL('https://proxy.example.com/v1/'),
    'https://proxy.example.com/v1',
    'eleven: Remove trailing slash',
  );
  eq(
    normalizeElevenLabsTtsBaseURL(
      'https://proxy.example.com/v1/text-to-speech/abc',
    ),
    'https://proxy.example.com/v1',
    'eleven: Remove mistakenly stuck text-to-speech suffix',
  );
  eq(
    buildElevenLabsTtsURL('https://api.elevenlabs.io/v1', 'voice id'),
    'https://api.elevenlabs.io/v1/text-to-speech/voice%20id?output_format=pcm_24000',
    'eleven: endpoint splicing + voiceId encoding + pcm_24000',
  );

  eq(clampElevenLabsSpeed(1.4), 1.2, 'eleven: speed clamp upper bound 1.2');
  eq(clampElevenLabsSpeed(0.5), 0.7, 'eleven: speed clamp Nether 0.7');
  eq(clampElevenLabsSpeed(undefined), 1, 'eleven: Invalid speed fall back 1');

  eq(
    buildElevenLabsBody('hi', 'eleven_multilingual_v2', 1),
    { text: 'hi', model_id: 'eleven_multilingual_v2' },
    'eleven: Original speed omitted voice_settings',
  );
  eq(
    buildElevenLabsBody('hi', 'eleven_multilingual_v2', 1.4),
    {
      text: 'hi',
      model_id: 'eleven_multilingual_v2',
      voice_settings: { speed: 1.2 },
    },
    'eleven: Transcendence speed clamp enter voice_settings',
  );

  // Tone list pulling and name mapping
  eq(
    buildElevenLabsVoicesURL('https://api.elevenlabs.io/v1'),
    'https://api.elevenlabs.io/v1/voices',
    'eleven: voices endpoint splicing',
  );
  eq(
    mapElevenLabsVoices({
      voices: [
        { voice_id: 'a1', name: 'Sarah' },
        { voice_id: 'b2', name: '' },
        { voice_id: '', name: 'Ghost' },
        'garbage',
      ],
    }),
    [
      { id: 'a1', name: 'Sarah' },
      { id: 'b2', name: 'b2' },
    ],
    'eleven: voices response tolerant parsing (empty name falls back to id, bad entries skipped)',
  );
  eq(mapElevenLabsVoices({}), [], 'eleven: None voices Field returns empty');
  eq(
    mapElevenLabsVoices({
      voices: [
        {
          voice_id: 'child',
          labels: {
            age: 'child',
            gender: 'female',
            language: 'zh-CN',
            use_case: 'animation',
          },
        },
      ],
    }),
    [
      {
        id: 'child',
        name: 'child',
        lang: 'zh-CN',
        gender: 'child',
        styles: ['anime'],
      },
    ],
    'eleven: declared child/language/style metadata is retained',
  );

  const labeled = {
    type: 'elevenlabs',
    voiceLabels: '{"a1":"Sarah","bad":""}',
  };
  eq(
    parseTtsVoiceLabels(labeled),
    { a1: 'Sarah' },
    'labels: JSON String parsing and eliminating null values',
  );
  eq(parseTtsVoiceLabels({ voiceLabels: '{oops' }), {}, 'labels: bad JSON Return to short');
  eq(resolveTtsVoiceLabel(labeled, 'a1'), 'Sarah', 'labels: Instance mapping takes precedence');
  eq(
    resolveTtsVoiceLabel(labeled, 'EXAVITQu4vr4xnSDxMaL'),
    'Sarah',
    'labels: Fallback built-in when not pulled premade mapping',
  );
  eq(
    resolveTtsVoiceLabel(labeled, 'unknown-id'),
    'unknown-id',
    'labels: Display as is without mapping id',
  );
  eq(
    resolveTtsVoiceLabel(
      { type: 'volcengine' },
      'zh_female_shuangkuaisisi_uranus_bigtts',
    ),
    'zh_female_shuangkuaisisi_uranus_bigtts',
    'labels: volcengine Built-in Chinese name mapping',
  );
}

// ── volcengineTtsUtils:Rate conversion / body structure / Stream parsing / Misclassification ─────────────

{
  // speech_rate linear conversion: (speed - 1) × 100, clamp [-50, 100], ≈1/invalid → null
  eq(speedToVolcSpeechRate(0.5), -50, 'volc: speed 0.5 → -50');
  eq(speedToVolcSpeechRate(1), null, 'volc: Original speed omitted fields');
  eq(speedToVolcSpeechRate(1.3), 30, 'volc: speed 1.3 → 30');
  eq(speedToVolcSpeechRate(2), 100, 'volc: speed 2.0 → 100');
  eq(speedToVolcSpeechRate(2.5), 100, 'volc: Super upper bound clamp 100');
  eq(speedToVolcSpeechRate(0.3), -50, 'volc: Super lower bound clamp -50');
  eq(speedToVolcSpeechRate(undefined), null, 'volc: Invalid speed → null');
  eq(speedToVolcSpeechRate(1.004), null, 'volc: After conversion ≈0 Omit fields');

  eq(
    buildVolcTtsBody('hello', 'zh_female_xiaohe_uranus_bigtts', 1),
    {
      user: { uid: 'video-subtitle-master' },
      req_params: {
        text: 'hello',
        speaker: 'zh_female_xiaohe_uranus_bigtts',
        audio_params: { format: 'pcm', sample_rate: 24000 },
      },
    },
    'volc: body omits speech_rate at original speed, fixed pcm 24000',
  );
  eq(
    (
      buildVolcTtsBody('hello', 'v', 1.3) as {
        req_params: { audio_params: Record<string, unknown> };
      }
    ).req_params.audio_params,
    { format: 'pcm', sample_rate: 24000, speech_rate: 30 },
    'volc: body bring speech_rate',
  );

  const headers = buildVolcTtsHeaders(' key ', undefined, 'req-1');
  eq(headers['X-Api-Key'], 'key', 'volc: header key trim');
  eq(
    headers['X-Api-Resource-Id'],
    'seed-tts-2.0',
    'volc: resourceId Default fallback seed-tts-2.0',
  );
  eq(headers['X-Api-Request-Id'], 'req-1', 'volc: header Request id');

  // Stream parsing: shards separated by lines (official demo semantics)
  const pcmA = Buffer.from([1, 2, 3, 4]).toString('base64');
  const pcmB = Buffer.from([5, 6]).toString('base64');
  const okStream = [
    `{"code":0,"message":"","data":"${pcmA}"}`,
    '',
    `{"code":0,"message":"","data":"${pcmB}"}`,
    '{"code":20000000,"message":"ok","data":null,"usage":{"text_words":2}}',
  ].join('\n');
  const parsedOk = parseVolcTtsStream(okStream);
  eq(
    Array.from(parsedOk.pcm),
    [1, 2, 3, 4, 5, 6],
    'volc: multi-shard base64 spell in order PCM(Allow blank lines)',
  );
  eq(parsedOk.endCode, 20000000, 'volc: Terminate shard code Extract');
  eq(parsedOk.errorCode, null, 'volc: Success without error code');

  // Concatenated JSON objects without line breaks (brace-balanced scan)
  const glued = parseVolcTtsStream(
    `{"code":0,"data":"${pcmA}"}{"code":20000000,"message":"ok","data":null}`,
  );
  eq(Array.from(glued.pcm), [1, 2, 3, 4], 'volc: Straightforward segmentation without line breaks can be parsed');
  eq(glued.endCode, 20000000, 'volc: Direct spelling form termination code extraction');

  const errStream = [
    `{"code":0,"message":"","data":"${pcmA}"}`,
    '{"code":55000000,"message":"resource ID is mismatched with speaker related resource","data":null}',
    `{"code":0,"message":"","data":"${pcmB}"}`,
  ].join('\n');
  const parsedErr = parseVolcTtsStream(errStream);
  eq(parsedErr.errorCode, 55000000, 'volc: Wrong sharding code Withdraw and stop consuming');
  eq(Array.from(parsedErr.pcm), [1, 2, 3, 4], 'volc: After the error, the shard will no longer be consumed.');
  ok(/mismatched/.test(parsedErr.message), 'volc: Error message Extract');

  eq(
    parseVolcTtsStream('garbage not json\n{"oops').pcm.length,
    0,
    'volc: Not JSON Content error tolerance is empty result',
  );
  // Measured (2026-07): HTTP 401 error body is wrapped in header
  const headerErr = parseVolcTtsStream(
    '{"header":{"reqid":"1b2a2d10","code":45000010,"message":"Invalid X-Api-Key"}}',
  );
  eq(headerErr.errorCode, 45000010, 'volc: header.code Error form can be extracted');
  eq(headerErr.message, 'Invalid X-Api-Key', 'volc: header.message Extract');
  // message Curly braces within strings do not interfere brace Scan
  eq(
    parseVolcTtsStream('{"code":20000000,"message":"a{b}c\\"d","data":null}')
      .endCode,
    20000000,
    'volc: curly braces inside string/Escaping does not interfere with shard extraction',
  );

  // Misclassification of four types of orientation + unknown pullback
  ok(
    /Doubao voice|Ark/.test(volcTtsErrorHint(401, null, 'Invalid X-Api-Key')),
    'volc: 401 point to API Key Source',
  );
  ok(
    /Concurrency|Quota/.test(
      volcTtsErrorHint(200, 45000000, 'quota exceeded for types: concurrency'),
    ),
    'volc: Concurrent current limiting boot(quota Keywords take precedence over 45000000)',
  );
  ok(
    /voice/i.test(
      volcTtsErrorHint(
        200,
        45000000,
        'speaker permission denied: get resource id: access denied',
      ),
    ),
    'volc: 45000000 speaker Point to timbre',
  );
  ok(
    /seed-tts-2\.0/.test(
      volcTtsErrorHint(
        200,
        55000000,
        'resource ID is mismatched with speaker related resource',
      ),
    ),
    'volc: 55000000 mismatch Point to resource version correspondence',
  );
  ok(
    /too long|split|length/i.test(volcTtsErrorHint(200, 40402003, 'exceed max limit')),
    'volc: 40402003 Pointing to text that is too long',
  );
  ok(
    /HTTP 500.*code 55000001/.test(volcTtsErrorHint(500, 55000001, 'boom')),
    'volc: Unknown error revealed HTTP Status and code',
  );
}

// ── Character timbre: resolution priority / config access control / sidecar alignment ─────────────────────────
{
  const cue = {
    speakerIds: [2, 1],
    primarySpeakerId: 1,
  };
  eq(primaryDubbingSpeakerId(cue), 1, 'speaker voice: Explicit main characters take precedence');
  eq(
    resolveDubbingVoiceId(cue, { '1': 'host-voice' }, 'global-voice'),
    'host-voice',
    'speaker voice: Inherit the main role when there is no single sentence coverage',
  );
  eq(
    resolveDubbingVoiceId(
      { ...cue, voiceId: 'override-voice' },
      { '1': 'host-voice' },
      'global-voice',
    ),
    'override-voice',
    'speaker voice: Single sentence coverage takes precedence over roles',
  );
  eq(
    resolveDubbingVoiceId(
      cue,
      { '1': DUBBING_GLOBAL_VOICE_ID },
      'global-voice',
    ),
    'global-voice',
    'speaker voice: Explicitly following globals is not confused with unconfigured',
  );
  ok(cueInheritsSpeaker(cue, 1), 'speaker voice: main character cue inherit the role');
  ok(
    !cueInheritsSpeaker({ ...cue, voiceId: 'override' }, 1),
    'speaker voice: Single sentence coverage is not affected by batch modification of roles',
  );
  ok(
    dubbingVoiceNeedsUpdate(
      cue,
      { '1': 'guest-voice' },
      'global-voice',
      'host-voice',
    ),
    "speaker voice: The character's voice has been generated after the change. cue Mark expired",
  );
  ok(
    !dubbingVoiceNeedsUpdate(
      { ...cue, voiceId: 'override-voice' },
      { '1': 'guest-voice' },
      'global-voice',
      'override-voice',
    ),
    'speaker voice: Character timbre changes do not affect explicit single sentence coverage',
  );
  ok(
    !dubbingVoiceNeedsUpdate(
      cue,
      { '1': 'host-voice' },
      'global-voice',
      'host-voice',
    ),
    'speaker voice: Old audio no longer expires after mapping is restored',
  );

  const speakers = [
    { id: 1, cueCount: 2 },
    { id: 2, cueCount: 1 },
  ];
  eq(
    missingDubbingSpeakerVoiceIds(speakers, {}, new Set(['a'])),
    [1, 2],
    'speaker voice: Multiple roles need to be explicitly configured',
  );
  eq(
    missingDubbingSpeakerVoiceIds(
      speakers,
      { '1': DUBBING_GLOBAL_VOICE_ID, '2': 'missing' },
      new Set(['a']),
    ),
    [2],
    'speaker voice: After engine switching, unavailable sounds return to waiting for selection.',
  );
  eq(
    missingDubbingSpeakerVoiceIds([{ id: 1, cueCount: 3 }], {}, new Set()),
    [],
    'speaker voice: A single character maintains the original global timbre process',
  );
  eq(
    withDubbingGlobalSpeakerFallback(speakers, { '1': 'host-voice' }),
    { '1': 'host-voice', '2': DUBBING_GLOBAL_VOICE_ID },
    'speaker voice: headless The pipeline retains existing mappings and lets unconfigured roles explicitly follow the global',
  );
  eq(
    withDubbingGlobalSpeakerFallback(speakers, {}, new Set([2])),
    { '1': DUBBING_GLOBAL_VOICE_ID },
    'speaker voice: headless Pipeline does not cover role merge conflicts that still need to be acknowledged',
  );

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dub-speaker-test-'));
  const subtitlePath = path.join(root, 'episode.srt');
  fs.writeFileSync(subtitlePath, 'fixture');
  const sidecarDir = path.join(root, '.smartsub-proofread');
  fs.mkdirSync(sidecarDir);
  fs.writeFileSync(
    path.join(sidecarDir, 'episode.json'),
    JSON.stringify({
      version: 2,
      meta: {
        createdAt: '2026-08-05T00:00:00.000Z',
        updatedAt: '2026-08-05T00:00:00.000Z',
        targetFile: subtitlePath,
      },
      speakers: [
        { id: 1, displayName: 'Moderator', color: '#2563eb' },
        { id: 2, displayName: 'Guest', color: '#dc2626' },
      ],
      cues: [
        {
          id: '1',
          startMs: 0,
          endMs: 1000,
          source: '',
          target: 'hello',
          speakerIds: [1],
          primarySpeakerId: 1,
        },
        {
          id: '2',
          startMs: 1000,
          endMs: 3000,
          source: '',
          target: 'welcome',
          speakerIds: [2, 1],
          primarySpeakerId: 2,
        },
      ],
    }),
  );
  const metadata = loadDubbingSpeakerMetadata(subtitlePath, [
    { startMs: 0, endMs: 1000, text: 'hello' },
    { startMs: 1000, endMs: 3000, text: 'welcome' },
  ]);
  eq(
    metadata.speakers.map((speaker) => speaker.name),
    ['Moderator', 'Guest'],
    'speaker voice: Automatically discover same origins sidecar and sorted by first occurrence',
  );
  eq(
    metadata.assignments[1],
    { speakerIds: [2, 1], primarySpeakerId: 2 },
    'speaker voice: Multiple character attributes and main characters are fully retained',
  );
  eq(metadata.speakers[0].cueCount, 2, 'speaker voice: overlap cue Included in character sentences');
  eq(
    metadata.speakers[1].totalDurationMs,
    2000,
    'speaker voice: Estimated total time for the role cue cumulative',
  );
  fs.rmSync(root, { recursive: true, force: true });
}

// ── sidecar autodiscovery: explicit path → managed directory → legacy directory next to subtitles; multiple hits at the same location take the most recently modified ──
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dub-sidecar-order-'));
  const managedRoot = path.join(root, 'userData', 'proofread-data');
  const videoDir = path.join(root, 'videos');
  const legacyDir = path.join(videoDir, LEGACY_PROOFREAD_DIR);
  fs.mkdirSync(managedRoot, { recursive: true });
  fs.mkdirSync(legacyDir, { recursive: true });
  const subtitlePath = path.join(videoDir, 'episode.srt');
  const otherSubtitlePath = path.join(videoDir, 'other.srt');
  fs.writeFileSync(subtitlePath, 'fixture');

  const sidecarJson = (targetFile: string) =>
    JSON.stringify({
      version: 2,
      meta: {
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
        targetFile,
      },
      speakers: [{ id: 1, displayName: 'Moderator', color: '#2563eb' }],
      cues: [
        {
          id: '1',
          startMs: 0,
          endMs: 1000,
          source: '',
          target: 'hello',
          speakerIds: [1],
          primarySpeakerId: 1,
        },
      ],
    });
  const baseSeconds = Math.floor(Date.now() / 1000) - 3600;
  const touch = (filePath: string, age: number) => {
    const seconds = baseSeconds + age;
    fs.utimesSync(filePath, seconds, seconds);
  };
  const put = (dir: string, name: string, targetFile: string, age: number) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, sidecarJson(targetFile));
    touch(filePath, age);
    return filePath;
  };
  const found = (explicitPath?: string) =>
    findDubbingProofreadDataFile(subtitlePath, explicitPath)?.filePath ?? null;

  try {
    setProofreadDataRoot(undefined);
    const legacyOld = put(legacyDir, 'a-old.json', subtitlePath, 10);
    const legacyNew = put(legacyDir, 'b-new.json', subtitlePath, 20);
    eq(
      found(),
      legacyNew,
      'sidecar discovery: If there are multiple hits in the old directory, take the most recent modification, rather than the first one in directory traversal',
    );

    setProofreadDataRoot(managedRoot);
    eq(
      found(),
      legacyNew,
      'sidecar discovery: When theHosted directory does not match, it falls back to the old directory next to the subtitle.',
    );

    const managedA = put(managedRoot, 'a.json', subtitlePath, 5);
    eq(
      found(),
      managedA,
      'sidecar discovery: Hosted directories take precedence over legacy directories, even if the old directory is updated',
    );

    const managedB = put(managedRoot, 'b.json', subtitlePath, 30);
    eq(found(), managedB, 'sidecar discovery: Get the most recent modification when the hosted directory has multiple hits');

    touch(managedA, 40);
    eq(
      found(),
      managedA,
      'sidecar discovery: Re-select the most recently modified version after modifying the time',
    );

    put(managedRoot, 'unrelated.json', otherSubtitlePath, 100);
    const broken = path.join(managedRoot, 'broken.json');
    fs.writeFileSync(broken, '{ not json');
    touch(broken, 110);
    eq(
      found(),
      managedA,
      'sidecar discovery: Files belonging to other subtitles or that cannot be parsed are ignored even if they are the latest',
    );

    eq(
      found(legacyOld),
      legacyOld,
      'sidecar discovery: the explicit and parseable path is prioritized over thehosting directory',
    );
    eq(
      found(path.join(root, 'missing.json')),
      managedA,
      'sidecar discovery: Continue searching by hosted directory when explicit path does not exist',
    );
    eq(
      found(broken),
      managedA,
      'sidecar discovery: continue to search for the model in thehosting directory when the explicit path cannot be resolved',
    );

    const metadata = loadDubbingSpeakerMetadata(subtitlePath, [
      { startMs: 0, endMs: 1000, text: 'hello' },
    ]);
    eq(
      metadata.proofreadDataFile,
      managedA,
      'sidecar discovery: The role information is read from the one in the hosting directory.',
    );
    eq(
      metadata.speakers.map((speaker) => speaker.name),
      ['Moderator'],
      'sidecar discovery: The character names in the hosting directory will be brought into dubbing as usual.',
    );

    // Same sidecar rewritten to no longer match: the cached path digest must then be invalidated
    fs.writeFileSync(managedA, sidecarJson(otherSubtitlePath));
    touch(managedA, 200);
    eq(
      found(),
      managedB,
      'sidecar discovery: No longer matches after rewriting sidecar Will not continue to be hit by the cache',
    );

    fs.rmSync(managedB);
    eq(
      found(),
      legacyNew,
      'sidecar discovery: deleted sidecar will not continue to be hit by the cache, fall back to old directory',
    );

    setProofreadDataRoot(undefined);
    put(managedRoot, 'c.json', subtitlePath, 300);
    eq(
      found(),
      legacyNew,
      'sidecar discovery: only look in the old directory when the host does not inject thehosting directory',
    );
  } finally {
    setProofreadDataRoot(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// ── sessionStore: Session persistence (metadata round-trip / hash verification / missing artifact fallback / delete) ──
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dub-session-test-'));
  setDubbingSessionsRoot(root);

  // hash Certainty and content sensitivity
  eq(
    hashSubtitleContent('hello'),
    hashSubtitleContent('hello'),
    'session: Same content hash consistent',
  );
  ok(
    hashSubtitleContent('hello') !== hashSubtitleContent('hello!'),
    'session: Content changes hash different',
  );

  const sessionId = 'test-session-1';
  const dir = getSessionDir(sessionId);
  fs.mkdirSync(dir, { recursive: true });
  // Row-level wav: 0 exists, 1 missing
  fs.writeFileSync(path.join(dir, 'cue-0.wav'), Buffer.alloc(64));

  const meta: DubbingSessionMeta = {
    version: 1,
    sessionId,
    subtitlePath: '/tmp/a.srt',
    subtitleHash: hashSubtitleContent('1\n00:00:00,000 --> 00:00:01,000\nhi\n'),
    videoPath: undefined,
    mediaDurationMs: 60000,
    updatedAt: Date.now(),
    proofreadDataFile: '/tmp/proofread.json',
    speakers: [
      {
        id: 1,
        name: 'Host',
        color: '#2563eb',
        cueCount: 2,
        totalDurationMs: 2000,
      },
    ],
    speakerVoiceMap: { '1': 'host-voice' },
    cues: [
      {
        index: 0,
        startMs: 0,
        endMs: 1000,
        text: 'hi',
        speakerIds: [1],
        primarySpeakerId: 1,
        synthesizedVoiceId: 'host-voice',
        needsUpdate: false,
        status: 'done',
        overlap: false,
        finalMs: 900,
        appliedSpeed: 1,
        wavFile: 'cue-0.wav',
        action: { type: 'none' },
      },
      {
        index: 1,
        startMs: 1000,
        endMs: 2000,
        text: 'yo',
        voiceId: 'voice-x',
        status: 'done',
        overlap: false,
        finalMs: 800,
        appliedSpeed: 1.1,
        wavFile: 'cue-1.wav',
        action: { type: 'preSpeed', speed: 1.1 },
      },
      {
        index: 2,
        startMs: 2000,
        endMs: 3000,
        text: 'err',
        status: 'failed',
        overlap: false,
        error: 'boom',
        action: { type: 'none' },
      },
    ],
  };

  // Metadata round trip
  flushSessionMeta(meta);
  const readBack = readSessionMeta(sessionId);
  ok(readBack !== null, 'session: Metadata can be read back');
  eq(readBack?.cues.length, 3, 'session: The number of rows is the same round-trip');
  eq(readBack?.subtitleHash, meta.subtitleHash, 'session: hash Consistent round trip');
  eq(readBack?.cues[1].voiceId, 'voice-x', 'session: row level voice Covering round trip');
  eq(
    readBack?.speakerVoiceMap,
    { '1': 'host-voice' },
    'session: Character timbre mapping round trip',
  );
  eq(readBack?.speakers?.[0].name, 'Host', 'session: Character roster round trip');
  eq(
    readBack?.cues[0].synthesizedVoiceId,
    'host-voice',
    'session: Actual synthesized sound round trip',
  );

  // Artifact resolution: exists → absolute path; missing → downgraded to pending (keep text and voice)
  const resolved0 = resolvePersistedCue(sessionId, readBack!.cues[0]);
  eq(
    resolved0.wavPath,
    path.join(dir, 'cue-0.wav'),
    'session: Product existence resolves to absolute path',
  );
  eq(resolved0.status, 'done', 'session: The product exists and remains complete');
  const resolved1 = resolvePersistedCue(sessionId, readBack!.cues[1]);
  eq(resolved1.status, 'pending', 'session: Product missing and downgraded to be synthesized');
  eq(resolved1.wavPath, undefined, 'session: Missing lines clear product path');
  eq(resolved1.voiceId, 'voice-x', 'session: Downgrade retains row level voice');
  const resolved2 = resolvePersistedCue(sessionId, readBack!.cues[2]);
  eq(resolved2.status, 'failed', 'session: Failed lines remain in failed state (can be retried)');

  // corrupt metadata → null
  fs.writeFileSync(path.join(dir, 'session.json'), '{broken');
  eq(readSessionMeta(sessionId), null, 'session: Corrupt metadata returned null');

  // Delete linkage
  deleteSessionData(sessionId);
  ok(!fs.existsSync(dir), 'session: Delete clean session directory');

  fs.rmSync(root, { recursive: true, force: true });
}

// ── bilingual deliverables (issue #537): The dubbing only reads the translation, display layer remains bilingual ──────────────────
{
  const dir = path.join(os.tmpdir(), 'bilingual-script-paths');
  const delivered = path.join(dir, 'episode.zh-en.srt');
  const sidecarOf = (
    translateContent: string | undefined,
    cues: Array<{
      source: string;
      target: string;
      startMs?: number;
      endMs?: number;
    }>,
    meta: Partial<ProofreadDataFileV2['meta']> = {},
  ): ProofreadDataFileV2 => ({
    version: 2,
    meta: {
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
      sourceLanguage: 'en',
      targetLanguage: 'zh-hant',
      translateContent,
      sourceFile: path.join(dir, 'episode.srt'),
      targetFile: path.join(dir, 'episode.zh.srt'),
      finalTargetFile: delivered,
      translatedSubtitleFiles: [delivered],
      ...meta,
    },
    speakers: [],
    cues: cues.map((cue, index) => ({
      id: String(index + 1),
      startMs: cue.startMs ?? index * 1000,
      endMs: cue.endMs ?? index * 1000 + 900,
      source: cue.source,
      target: cue.target,
    })),
  });
  const parsed = (texts: string[]) =>
    texts.map((text, index) => ({
      startMs: index * 1000,
      endMs: index * 1000 + 900,
      text,
    }));
  const flatten = (text: string) => text.replace(/\n+/g, ' ').trim();

  // Original text first: the translation is the last line
  {
    const script = resolveDubbingScript(
      delivered,
      parsed(['Hello there.\nhello.', 'How are you?\nhow are you?']),
      sidecarOf('sourceAndTranslate', [
        { source: 'Hello there.', target: 'hello.' },
        { source: 'How are you?', target: 'how are you?' },
      ]),
    );
    eq(
      script.bilingual,
      'sourceAndTranslate',
      'bilingual script: Identify bilingual deliverables with original text first',
    );
    eq(
      script.cues.map((cue) => cue.text),
      ['hello.', 'how are you?'],
      'bilingual script: Dubbing text only contains translations',
    );
    eq(
      script.cues[0].display,
      { lines: ['Hello there.', 'hello.'], from: 1, to: 2 },
      'bilingual script: Display the line where the structure record translation is located',
    );
    eq(script.unresolved, [], 'bilingual script: No omissions when all positioning is successful');
    eq(
      script.targetLanguage,
      'zh-Hant',
      'bilingual script: translation language sidecar target language and normalize',
    );
  }

  // Translation first: the translation is the first line
  {
    const script = resolveDubbingScript(
      delivered,
      parsed(['hello.\nHello there.', 'how are you?\nHow are you?']),
      sidecarOf('translateAndSource', [
        { source: 'Hello there.', target: 'hello.' },
        { source: 'How are you?', target: 'how are you?' },
      ]),
    );
    eq(
      script.bilingual,
      'translateAndSource',
      'bilingual script: Identify bilingual deliverables with translation first',
    );
    eq(
      script.cues.map((cue) => cue.text),
      ['hello.', 'how are you?'],
      'bilingual script: When the translation comes first, only the translation is read',
    );
    eq(
      script.cues[1].display,
      { lines: ['how are you?', 'How are you?'], from: 0, to: 1 },
      'bilingual script: Translation first, the time range starts from the first line',
    );
  }

  // Layout folding: multiple lines in sidecar are folded into one line in the deliverable (no spaces between CJK)
  {
    const script = resolveDubbingScript(
      delivered,
      parsed(['Hello, how are you?\nhello, how are you?']),
      sidecarOf('sourceAndTranslate', [
        { source: 'Hello,\nhow are you?', target: 'hello,\nhow are you?' },
      ]),
    );
    eq(
      script.cues[0].text,
      'hello, how are you?',
      'bilingual script: The folded translation still matches the sidecar (ignoring whitespace differences)',
    );
    eq(
      script.cues[0].display,
      { lines: ['Hello, how are you?', 'hello, how are you?'], from: 1, to: 2 },
      'bilingual script: folded display structure',
    );
  }

  // Legacy style template: original text and translation each retain multiple lines
  {
    const script = resolveDubbingScript(
      delivered,
      parsed(['Line one,\nline two.\nhello,\nhow are you?']),
      sidecarOf('sourceAndTranslate', [
        { source: 'Line one,\nline two.', target: 'hello,\nhow are you?' },
      ]),
    );
    eq(
      script.cues[0].text,
      'hello, how are you?',
      'bilingual script: Concatenate multiple lines of translation into one sentence using spaces, consistent with pure translation subtitles',
    );
    eq(
      script.cues[0].display,
      {
        lines: ['Line one,', 'line two.', 'hello,', 'how are you?'],
        from: 2,
        to: 4,
      },
      'bilingual script: The range of multi-line translation covers all translation lines',
    );
  }

  // Manually modified deliverables: document takes precedence, as long as one column matches it can be located
  {
    const script = resolveDubbingScript(
      delivered,
      parsed([
        'Hello there.\nrevised translation',
        'How are you (edited)?\nhow are you?',
        'Bye (edited).\nGoodbye (change).',
      ]),
      sidecarOf('sourceAndTranslate', [
        { source: 'Hello there.', target: 'old translation' },
        { source: 'How are you?', target: 'how are you?' },
        { source: 'Bye.', target: 'Goodbye.' },
      ]),
    );
    eq(
      script.cues.map((cue) => cue.text),
      ['revised translation', 'how are you?', 'Bye (edited). Goodbye (change).'],
      'bilingual script: Changed translation uses source column for positioning, changed source uses translation column, changing both keeps the entire cue',
    );
    eq(
      script.cues.map((cue) => cue.display?.to),
      [2, 2, undefined],
      'bilingual script: Only rows with successful positioning display structure',
    );
    eq(script.unresolved, [2], 'bilingual script: Unlocated rows are logged');
    eq(
      script.bilingual,
      'sourceAndTranslate',
      'bilingual script: Unable to locate individual rows does not affect overall recognition',
    );
  }

  // Only one line cue
  {
    const script = resolveDubbingScript(
      delivered,
      parsed(['hello.', 'Hello']),
      sidecarOf('sourceAndTranslate', [
        { source: '', target: 'hello.' },
        { source: 'Hello', target: '' },
      ]),
    );
    eq(
      script.cues[0].display,
      { lines: ['hello.'], from: 0, to: 1 },
      'bilingual script: When the original text is empty, the entire line is the translation.',
    );
    eq(
      script.cues.map((cue) => cue.text),
      ['hello.', 'Hello'],
      'bilingual script: Lines with missing translations remain as they are, do not guess the original text as the translation',
    );
    eq(script.unresolved, [1], 'bilingual script: Lines with missing translations are recorded as unlocated');
  }

  // Original text equals translation (proper nouns, numbers): pick by delivery order without getting the wrong line
  {
    const forward = resolveDubbingScript(
      delivered,
      parsed(['OK\nOK']),
      sidecarOf('sourceAndTranslate', [{ source: 'OK', target: 'OK' }]),
    );
    eq(
      forward.cues[0].display,
      { lines: ['OK', 'OK'], from: 1, to: 2 },
      'bilingual script: Take the last line when the original text comes first',
    );
    const backward = resolveDubbingScript(
      delivered,
      parsed(['OK\nOK']),
      sidecarOf('translateAndSource', [{ source: 'OK', target: 'OK' }]),
    );
    eq(
      backward.cues[0].display,
      { lines: ['OK', 'OK'], from: 0, to: 1 },
      'bilingual script: Take the first line when the translation comes first',
    );
  }

  // Alignment with sidecar follows speaker metadata rules: start/end time priority, index fallback when count matches, no guessing otherwise
  {
    const sidecar = sidecarOf('sourceAndTranslate', [
      { source: 'A', target: 'A', startMs: 0, endMs: 900 },
      { source: 'B', target: 'B', startMs: 1000, endMs: 1900 },
      { source: 'C', target: 'C', startMs: 2000, endMs: 2900 },
    ]);
    const byTime = resolveDubbingScript(
      delivered,
      [
        { startMs: 1000, endMs: 1900, text: 'B\nB' },
        { startMs: 2000, endMs: 2900, text: 'C\nC' },
      ],
      sidecar,
    );
    eq(
      byTime.cues.map((cue) => cue.text),
      ['B', 'C'],
      'bilingual script: aligns the start and end times regardless of the number of items',
    );
    const unmatched = resolveDubbingScript(
      delivered,
      [
        { startMs: 5000, endMs: 5900, text: 'B\nB' },
        { startMs: 6000, endMs: 6900, text: 'C\nC' },
      ],
      sidecar,
    );
    eq(
      unmatched.cues.map((cue) => cue.text),
      ['B B', 'C C'],
      'bilingual script: If the time does not match and the number of entries is different, no guess will be made, keep whole line',
    );
    eq(unmatched.unresolved, [0, 1], 'bilingual script: Record all lines that do not match');
    const retimed = resolveDubbingScript(
      delivered,
      [
        { startMs: 100, endMs: 1000, text: 'A\nA' },
        { startMs: 1100, endMs: 2000, text: 'B\nB' },
        { startMs: 2100, endMs: 3000, text: 'C\nC' },
      ],
      sidecar,
    );
    eq(
      retimed.cues.map((cue) => cue.text),
      ['A', 'B', 'C'],
      'bilingual script: Align the time axis when the number of items is the same but the time axis is externally adjusted.',
    );
  }

  // If the deliverable is not bilingual, it will be returned as is (behavior is exactly the same as before the change)
  {
    const twoLine = parsed(['first line\nsecond line', 'single line']);
    const legacy = twoLine.map((cue) => flatten(cue.text));
    const cues = [
      { source: 'x', target: 'first line' },
      { source: 'y', target: 'single line' },
    ];
    const bilingualSidecar = sidecarOf('sourceAndTranslate', cues);
    const cases: Array<[string, string, ProofreadDataFileV2 | null]> = [
      ['Pure translation file', bilingualSidecar.meta.targetFile!, bilingualSidecar],
      ['source language file', bilingualSidecar.meta.sourceFile!, bilingualSidecar],
      ['irrelevant files', path.join(dir, 'other.srt'), bilingualSidecar],
      ['No sidecar', delivered, null],
      ['Pure translation delivery', delivered, sidecarOf('onlyTranslate', cues)],
      ['Delivery content unknown', delivered, sidecarOf(undefined, cues)],
    ];
    for (const [name, subtitlePath, sidecar] of cases) {
      const script = resolveDubbingScript(subtitlePath, twoLine, sidecar);
      eq(
        script.cues.map((cue) => cue.text),
        legacy,
        `bilingual script: ${name}Keep the entire line of dubbing`,
      );
      eq(
        script.cues.some((cue) => cue.display),
        false,
        `bilingual script: ${name}No display structure`,
      );
      eq(
        script.bilingual,
        undefined,
        `bilingual script: ${name}Not counting bilingual deliverables`,
      );
      eq(script.unresolved, [], `bilingual script: ${name}No unlocated rows`);
    }
  }

  // Ownership: all delivery routes (including the second format and tempFinalSubtitleFile) only cover bilingual deliverables
  {
    const vtt = path.join(dir, 'episode.zh-en.vtt');
    const tempFinal = path.join(dir, 'tmp', 'episode.final.srt');
    const tempSource = path.join(dir, 'tmp', 'episode.source.srt');
    const sourceDelivery = path.join(dir, 'episode.en.srt');
    const { meta } = sidecarOf('translateAndSource', [], {
      translatedSubtitleFiles: [delivered, vtt],
      tempFinalSubtitleFile: tempFinal,
      tempSrtFile: tempSource,
      sourceSubtitleFiles: [sourceDelivery],
    });
    for (const file of [delivered, vtt, tempFinal]) {
      eq(
        bilingualContentType(meta, file),
        'translateAndSource',
        `bilingual script: ${path.basename(file)} is a bilingual deliverable`,
      );
    }
    for (const file of [
      meta.targetFile!,
      meta.sourceFile!,
      tempSource,
      sourceDelivery,
      path.join(dir, 'other.srt'),
    ]) {
      eq(
        bilingualContentType(meta, file),
        undefined,
        `bilingual script: ${path.basename(file)} Not a bilingual deliverable`,
      );
    }
    eq(
      bilingualContentType(
        { ...meta, translateContent: 'onlyTranslate' },
        delivered,
      ),
      undefined,
      'bilingual script: Pure translation delivery is not bilingual',
    );
    eq(
      bilingualContentType({ ...meta, translateContent: undefined }, delivered),
      undefined,
      'bilingual script: No guessing when delivery content is unknown',
    );
  }

  // Delivery subtitles written by the production environment's typesetting function (consistent with
  // buildSubtitleFileContent in ipcHandlers): two orders × template/two-line layout × with/without speaker name.
  // Regardless of line wrapping or name prefix, translation must be located and restored cleanly on export.
  {
    const pairs: Array<[string, string, string]> = [
      ['en-zh', 'Hello there.', 'hello.'],
      [
        'en-zh long sentences',
        'Hello there, welcome to our show, we have a lot to cover today.',
        'hello, welcome to our show, We have a lot to cover today.',
      ],
      ['ja-en', '\u3053\u3093\u306B\u3061\u306F\u3001Yuan Ji\u3067\u3059\u304B\u3002', 'Hello, how are you?'],
      ['de-fr', 'Guten Morgen, wie geht es dir?', 'Bonjour, comment vas-tu ?'],
      [
        'zh-ja',
        'hello, welcome to watch.',
        '\u3053\u3093\u306B\u3061\u306F\u3001\u3054See\u3044\u305F\u3060\u304D\u3042\u308A\u304C\u3068\u3046\u3054\u3056\u3044\u307E\u3059\u3002',
      ],
      [
        'Multiple rows and double columns',
        'Hello there,\nwelcome to the show.',
        'hello,\nwelcome to the show.',
      ],
      ['Multiple lines of original text', 'Hello there,\nwelcome.', 'hello, welcome.'],
      ['The original translation is the same', 'OK', 'OK'],
      ['Pure bracket content', '[Music]', '[music]'],
    ];
    const speakers = [{ id: 1, displayName: 'Alice', color: '#2563eb' }];
    const failures: string[] = [];
    let combinations = 0;
    for (const content of [
      'sourceAndTranslate',
      'translateAndSource',
    ] as const) {
      for (const layout of ['template', 'two-line'] as const) {
        for (const named of [false, true]) {
          for (const [name, source, target] of pairs) {
            combinations++;
            const cue = { speakerIds: named ? [1] : [] };
            const label = named
              ? `${prefixTextWithSpeakerNames('', cue, speakers)} `
              : '';
            const text =
              layout === 'two-line'
                ? layoutSubtitleColumns(
                    source,
                    target,
                    content,
                    { subtitleLayout: 'two-line', subtitleLineWidth: 42 },
                    label,
                  )
                : prefixTextWithSpeakerNames(
                    renderTemplate(CONTENT_TEMPLATES[content], {
                      sourceContent: source,
                      targetContent: target,
                    }).replace(/\n+$/, ''),
                    cue,
                    speakers,
                  );
            const script = resolveDubbingScript(
              delivered,
              parsed([text]),
              sidecarOf(content, [{ source, target }]),
            );
            const spoken = script.cues[0].text;
            // Speaker name is written before the full text: belongs to the translation line when translation comes first, otherwise not.
            const expected =
              (content === 'translateAndSource' ? label : '') + target;
            const restored = composeDisplayText({
              text: spoken,
              display: script.cues[0].display,
            });
            if (
              script.unresolved.length ||
              spoken.replace(/\s+/g, '') !== expected.replace(/\s+/g, '') ||
              restored !== text
            )
              failures.push(
                `${content} / ${layout} / ${named ? "with speaker's name" : "No speaker's name"} / ${name}`,
              );
          }
        }
      }
    }
    eq(combinations, 72, 'bilingual script: Number of combinations for production typesetting');
    eq(
      failures,
      [],
      'bilingual script: The bilingual subtitles produced by production typesetting can locate the translation and restore it to its original form.',
    );
  }

  // Display text with delayed subtitles: restored verbatim when unedited, replaces only the translation line when edited
  {
    const display = { lines: ['Hello there.', 'hello.'], from: 1, to: 2 };
    eq(
      composeDisplayText({ text: 'hello.', display }),
      'Hello there.\nhello.',
      'display: Restore bilingualism of delivered subtitles when not edited',
    );
    eq(
      composeDisplayText({ text: 'Hello.', display }),
      'Hello there.\nHello.',
      'display: After editing, only the translation lines are replaced, original text retained',
    );
    eq(
      composeDisplayText({ text: '  ', display }),
      'Hello there.',
      'display: When the translation is cleared, only the original lines remain',
    );
    eq(
      composeDisplayText({ text: 'hello.' }),
      'hello.',
      'display: Get conversational text when there is no display structure',
    );
    const multi = {
      lines: ['Line one,', 'line two.', 'hello,', 'how are you?'],
      from: 2,
      to: 4,
    };
    eq(
      composeDisplayText({ text: 'hello, how are you?', display: multi }),
      'Line one,\nline two.\nhello,\nhow are you?',
      'display: Restore multi-line translations line by line without editing',
    );
    eq(
      composeDisplayText({ text: 'new translation', display: multi }),
      'Line one,\nline two.\nnew translation',
      'display: Multiple lines of translation are edited and merged into one line',
    );
    eq(
      composeDisplayText({
        text: 'change',
        display: { lines: ['hello.', 'Hello there.'], from: 0, to: 1 },
      }),
      'change\nHello there.',
      'display: Replace the first line with translation first',
    );
  }
}

// ── Bilingual deliverable sidecar ownership: second delivery format and tempFinalSubtitleFile can also be claimed ──
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dub-bilingual-owner-'));
  const managedRoot = path.join(root, 'proofread-data');
  fs.mkdirSync(managedRoot, { recursive: true });
  const files = {
    primarySrt: path.join(root, 'episode.srt'),
    secondVtt: path.join(root, 'episode.vtt'),
    tempFinal: path.join(root, 'tmp', 'episode.final.srt'),
    tempSource: path.join(root, 'tmp', 'episode.source.srt'),
    sourceVtt: path.join(root, 'episode.en.vtt'),
    pureTranslation: path.join(root, 'tmp', 'episode.zh.srt'),
  };
  const sidecarFile = path.join(managedRoot, 'episode.json');
  fs.writeFileSync(
    sidecarFile,
    JSON.stringify({
      version: 2,
      speakers: [],
      meta: {
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
        translateContent: 'sourceAndTranslate',
        sourceFile: path.join(root, 'episode.en.srt'),
        targetFile: files.pureTranslation,
        finalTargetFile: files.primarySrt,
        translatedSubtitleFiles: [files.primarySrt, files.secondVtt],
        sourceSubtitleFiles: [
          path.join(root, 'episode.en.srt'),
          files.sourceVtt,
        ],
        tempSrtFile: files.tempSource,
        tempFinalSubtitleFile: files.tempFinal,
      },
      cues: [
        { id: '1', startMs: 0, endMs: 900, source: 'Hello', target: 'hello' },
      ],
    }),
  );
  try {
    setProofreadDataRoot(managedRoot);
    for (const [name, file] of Object.entries(files)) {
      eq(
        findDubbingProofreadDataFile(file)?.filePath ?? null,
        sidecarFile,
        `sidecar discovery: ${name} Belongs to record it sidecar`,
      );
    }
    eq(
      findDubbingProofreadDataFile(path.join(root, 'unrelated.srt')),
      null,
      'sidecar discovery: Irrelevant subtitles are not claimed',
    );
  } finally {
    setProofreadDataRoot(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

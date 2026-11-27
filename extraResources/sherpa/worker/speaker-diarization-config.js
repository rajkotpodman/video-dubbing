'use strict';

// Pure functions for speaker diarization config. Shared via require by both the worker and targeted unit tests
// to avoid duplicating native parameter mappings. Zero dependencies; input paths are validated by the main process.

/**
 * @typedef {Object} SpeakerDiarizationRequest
 * @property {string} segmentationModel
 * @property {string} embeddingModel
 * @property {number} [numClusters] Positive integer for known speaker count; other values use automatic clustering.
 * @property {number} [numThreads]
 */

/**
 * Build sherpa-onnx OfflineSpeakerDiarizationConfig.
 *
 * @param {SpeakerDiarizationRequest} req
 * @returns {object}
 */
function buildSpeakerDiarizationConfig(req) {
  const numThreads = Math.max(1, Math.min(8, Number(req.numThreads) || 2));
  const numClusters =
    Number.isInteger(req.numClusters) && req.numClusters > 0
      ? req.numClusters
      : -1;

  return {
    segmentation: {
      pyannote: { model: req.segmentationModel },
      numThreads,
      debug: 0,
      provider: 'cpu',
    },
    embedding: {
      model: req.embeddingModel,
      numThreads,
      debug: 0,
      provider: 'cpu',
    },
    clustering: {
      numClusters,
      threshold: 0.5,
    },
    minDurationOn: 0.2,
    minDurationOff: 0.5,
  };
}

module.exports = { buildSpeakerDiarizationConfig };

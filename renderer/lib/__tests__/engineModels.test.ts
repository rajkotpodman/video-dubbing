import {
  getEngineModelGroups,
  hasAnyModelAnyEngine,
} from '../engineModels';

test('China-origin local ASR engines are omitted from task model catalogs', () => {
  const info = {
    funasrVadInstalled: true,
    funasrAsrModelsInstalled: ['sense-voice'],
    qwenVadInstalled: true,
    qwenModelsInstalled: ['qwen3-asr'],
    fireRedVadInstalled: true,
    fireRedModelsInstalled: ['fire-red-asr'],
  };

  expect(getEngineModelGroups(info)).toEqual([]);
  expect(hasAnyModelAnyEngine(info)).toBe(false);
});

test('Parakeet remains available in local task model catalogs', () => {
  const groups = getEngineModelGroups({
    parakeetVadInstalled: true,
    parakeetModelsInstalled: ['parakeet-tdt-0.6b-v2'],
  });

  expect(groups).toEqual([
    { engine: 'parakeet', models: ['parakeet-tdt-0.6b-v2'] },
  ]);
});

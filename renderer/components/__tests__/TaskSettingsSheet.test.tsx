import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useForm } from 'react-hook-form';
import TaskSettingsSheet from '../tasks/TaskSettingsSheet';
import { getTaskTypeBySlug } from '../../lib/taskTypes';
import {
  applyScenarioPreset,
  getScenarioState,
} from '../../lib/scenarioPresets';
import {
  resolveEffectiveSettings,
  TASK_VAD_FIELDS,
} from '../../../types/subtitleOutcome';
import { defaultUserConfig } from '../../../main/helpers/utils';

/**
 * More settings is where the user goes for everything the toolbar does not carry. It has to show
 * what applies to this task and nothing else, put the settings an ordinary user reaches for
 * on Commonly used and the ones that need the recognizer's vocabulary on expert, and never repeat what
 * the toolbar already owns.
 *
 * The test reads what the user reads: the real zh copy, the real factory defaults and a real
 * form. Radix's dialog, scroll area and select are replaced by plain elements (they cost
 * seconds in jsdom or need a pointer the test does not have); the tabs, switches and sliders
 * are the real ones.
 */
jest.mock('electron', () => ({ app: {} }));
jest.mock('next-i18next', () => {
  const i18next = jest.requireActual('i18next');
  const zh = i18next.createInstance();
  zh.init({
    lng: 'zh',
    ns: ['tasks', 'home', 'common'],
    defaultNS: 'tasks',
    resources: {
      zh: {
        tasks: jest.requireActual('../../public/locales/zh/tasks.json'),
        home: jest.requireActual('../../public/locales/zh/home.json'),
        common: jest.requireActual('../../public/locales/zh/common.json'),
      },
    },
    initImmediate: false,
    interpolation: { escapeValue: false },
  });
  return {
    useTranslation: (ns: string = 'tasks') => ({
      t: zh.getFixedT('zh', ns),
    }),
  };
});
jest.mock('@/components/ui/sheet', () => {
  const passthrough = ({ children }: any) => <div>{children}</div>;
  return {
    Sheet: ({ open, children }: any) => (open ? <div>{children}</div> : null),
    SheetContent: passthrough,
    SheetHeader: passthrough,
    SheetTitle: passthrough,
    SheetDescription: passthrough,
  };
});
jest.mock('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: any) => <div>{children}</div>,
}));
jest.mock('@/components/ui/select', () => {
  const React = require('react');
  const Context = React.createContext({});
  return {
    Select: ({ value, onValueChange, children }: any) => (
      <Context.Provider value={{ value, onValueChange }}>
        {children}
      </Context.Provider>
    ),
    SelectTrigger: React.forwardRef(({ children, ...props }: any, ref: any) => (
      <button type="button" role="combobox" ref={ref} {...props}>
        {children}
      </button>
    )),
    SelectValue: () => null,
    SelectContent: ({ children }: any) => <div role="listbox">{children}</div>,
    SelectItem: ({ value, children }: any) => {
      const { value: current, onValueChange } = React.useContext(Context);
      return (
        <div
          role="option"
          aria-selected={current === value}
          onClick={() => onValueChange?.(value)}
        >
          {children}
        </div>
      );
    },
  };
});

const GENERATE = getTaskTypeBySlug('generate')!;
const GENERATE_TRANSLATE = getTaskTypeBySlug('generate-translate')!;
const TRANSLATE = getTaskTypeBySlug('translate')!;

/** What `getUserConfig` hands the form of a fresh install. */
const FRESH = { ...defaultUserConfig, subtitleOutcome: 'balanced' };

let form: ReturnType<typeof useForm<any>>;
const onTabChange = jest.fn();

interface HarnessProps {
  typeDef: any;
  defaults?: Record<string, unknown>;
  hasMediaInput?: boolean;
  tab?: 'common' | 'expert';
  open?: boolean;
  controlled?: boolean;
}

function Harness({
  typeDef,
  defaults = FRESH,
  hasMediaInput,
  tab,
  open = true,
  controlled = true,
}: HarnessProps) {
  form = useForm({ defaultValues: defaults });
  return (
    <TaskSettingsSheet
      open={open}
      onOpenChange={() => {}}
      form={form}
      formData={form.watch()}
      typeDef={typeDef}
      hasMediaInput={hasMediaInput}
      tab={tab}
      onTabChange={controlled ? onTabChange : undefined}
    />
  );
}

const mount = async (props: HarnessProps) => {
  const view = render(<Harness {...props} />);
  await act(async () => {});
  return view;
};

/** Radix Tabs selects on pointer down. */
const openTab = async (name: string | RegExp) => {
  await act(async () => {
    fireEvent.mouseDown(screen.getByRole('tab', { name }), {
      button: 0,
      ctrlKey: false,
    });
  });
};
const change = async (name: string, value: unknown) => {
  await act(async () => {
    form.setValue(name, value, { shouldDirty: true });
  });
};
const groupIds = () =>
  screen
    .queryAllByTestId(/^settings-group-/)
    .map((group) => group.getAttribute('data-testid'));
const optionLabels = (container: HTMLElement) =>
  within(container)
    .getAllByRole('option')
    .map((option) => option.textContent);
const selectedOption = (container: HTMLElement) =>
  within(container).getByRole('option', { selected: true });

let speakerStatus: Record<string, unknown>;

beforeEach(() => {
  onTabChange.mockClear();
  speakerStatus = {};
  // Radix switches, sliders and tabs inside a <form> measure themselves.
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as any;
  window.ipc = {
    invoke: jest.fn(async (channel: string) => {
      if (channel === 'getSettings') return {};
      if (channel === 'getSpeakerDiarizationModelStatus') return speakerStatus;
      return undefined;
    }),
    send: jest.fn(),
    on: jest.fn(() => jest.fn()),
  } as any;
});

describe('what the panel is made of', () => {
  test('a media task gets the summary strip and two pages, opening on Commonly used', async () => {
    await mount({ typeDef: GENERATE });
    expect(screen.getByText('More settings')).toBeInTheDocument();
    expect(
      screen.getByText('Default value is suitable for most videos, adjust as needed'),
    ).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Commonly used' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('tab', { name: 'expert' })).toHaveAttribute(
      'aria-selected',
      'false',
    );
    expect(screen.getByTestId('settings-common')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-expert')).toBeNull();
    // A fresh install is the universal equilibrium scenario, untouched.
    expect(screen.getByTestId('settings-summary-scenario')).toHaveTextContent(
      'universal equilibrium',
    );
    expect(screen.queryByTestId('settings-summary-adjusted')).toBeNull();
    expect(screen.queryByTestId('settings-summary-restore')).toBeNull();
    expect(screen.queryByTestId('settings-expert-dot')).toBeNull();
  });

  test('a task that only translates is one page: no tabs, no scenario, nothing to transcribe', async () => {
    await mount({ typeDef: TRANSLATE });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByTestId('settings-summary')).toBeNull();
    expect(groupIds()).toEqual([
      'settings-group-translate',
      'settings-group-output',
      'settings-group-run',
    ]);
    // Nothing that belongs to speech recognition.
    expect(
      screen.queryByRole('switch', { name: 'Prioritize the use of internal subtitles' }),
    ).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Separation of roles' })).toBeNull();
    expect(screen.queryByText('Subtitle generation prompt words')).toBeNull();
    expect(screen.queryByText('Save source subtitle file')).toBeNull();
    expect(screen.queryByText('save audio')).toBeNull();
    // What it does need.
    expect(screen.getByText('translation style')).toBeInTheDocument();
    expect(screen.getByText('Subtitle file name settings')).toBeInTheDocument();
    expect(screen.getByText('Translation retries')).toBeInTheDocument();
  });

  test('a page the parent asks for still falls back to Commonly used when the task has no expert page', async () => {
    await mount({ typeDef: TRANSLATE, tab: 'expert' });
    expect(screen.getByTestId('settings-common')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-expert')).toBeNull();
  });

  test('repeats nothing the toolbar owns: no output format, no scenario banner', async () => {
    await mount({ typeDef: GENERATE_TRANSLATE });
    expect(screen.queryByText('Subtitle output format')).toBeNull();
    expect(screen.queryByText(/scene preset/)).toBeNull();
    expect(screen.queryByText(/Fine-tuning the following parameters will automatically switch to custom/)).toBeNull();
    // Nor the segmentation modes and the AI correction switch of Sentence fragmentation and refinement.
    expect(screen.queryByText(/AI sentence break|Intelligent sentence segmentation|No length limit/)).toBeNull();
  });

  test('the common page is the five groups in the order a task runs, with no expert setting in it', async () => {
    await mount({
      typeDef: GENERATE_TRANSLATE,
      defaults: { ...FRESH, transcriptionEngine: 'fasterWhisper' },
    });
    expect(groupIds()).toEqual([
      'settings-group-source',
      'settings-group-assist',
      'settings-group-translate',
      'settings-group-output',
      'settings-group-run',
    ]);
    const common = screen.getByTestId('settings-common');
    for (const expertText of [
      'Identify strategies',
      'Sentence segmentation and fine tuning',
      'Decoding parameters',
      'Advanced decoding parameters',
      'Voice activity detection (VAD)',
      'Maximum duration of a single subtitle (seconds)',
      'pause interval (seconds)',
      'Keep original pause',
    ]) {
      expect(within(common).queryByText(expertText)).toBeNull();
    }
  });

  test('the reference manuscript is one row: the explanation is a hint, a chosen file gets a card and a way to clear it', async () => {
    await mount({ typeDef: GENERATE });
    const row = screen.getByTestId('setting-manuscript');
    expect(within(row).getByText('global reference document (Keep everything in mind)')).toBeInTheDocument();
    expect(within(row).getByTestId('setting-hint')).toHaveAttribute(
      'aria-label',
      expect.stringContaining('videos that are not specified individually in the list will default to using the text'),
    );
    // The explanation lives in the hint; it is not printed on the page.
    expect(within(row).queryByText(/always reserved ASR timeline/)).toBeNull();
    expect(
      within(row).getByRole('button', { name: 'Choose TXT / Markdown' }),
    ).toBeInTheDocument();
    expect(
      within(row).queryByRole('button', { name: 'Clear references' }),
    ).toBeNull();

    await change('manuscriptPath', '/tmp/notes/talk.md');
    await change('manuscriptName', 'talk.md');
    expect(within(row).getByText('talk.md')).toBeInTheDocument();
    expect(within(row).getByText('/tmp/notes/talk.md')).toBeInTheDocument();
    expect(
      within(row).queryByRole('button', { name: 'Choose TXT / Markdown' }),
    ).toBeNull();
    expect(
      within(row).getByRole('button', { name: 'Change document' }),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(
        within(row).getByRole('button', { name: 'Clear references' }),
      );
    });
    expect(form.getValues('manuscriptPath')).toBe('');
    expect(form.getValues('manuscriptName')).toBe('');
    expect(
      within(row).getByRole('button', { name: 'Choose TXT / Markdown' }),
    ).toBeInTheDocument();
  });

  test('a wizard run whose input is only subtitle files has no recognition aids but keeps the rest', async () => {
    await mount({ typeDef: GENERATE_TRANSLATE, hasMediaInput: false });
    expect(screen.queryByTestId('settings-group-source')).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Separation of roles' })).toBeNull();
    expect(screen.getByTestId('settings-group-translate')).toBeInTheDocument();
    expect(screen.getByTestId('settings-group-output')).toBeInTheDocument();
    expect(screen.getByTestId('settings-group-run')).toBeInTheDocument();
  });
});

describe('rows that only matter while another setting is on', () => {
  test('the filler policy follows AI correction, shows what was saved, and hiding it keeps the value', async () => {
    await mount({
      typeDef: GENERATE_TRANSLATE,
      defaults: { ...FRESH, subtitleFillerPolicy: 'preserve' },
    });
    expect(screen.queryByTestId('setting-filler-policy')).toBeNull();

    await change('aiCorrection', true);
    const row = screen.getByTestId('setting-filler-policy');
    expect(selectedOption(row)).toHaveTextContent('Preserve emotional modal words');

    await change('aiCorrection', false);
    expect(screen.queryByTestId('setting-filler-policy')).toBeNull();
    expect(form.getValues('subtitleFillerPolicy')).toBe('preserve');
  });

  test('a task that does not translate has no translation style, but the filler policy still follows AI correction', async () => {
    await mount({ typeDef: GENERATE });
    expect(screen.queryByTestId('settings-group-translate')).toBeNull();
    expect(screen.queryByText('translation style')).toBeNull();
    await change('aiCorrection', true);
    expect(screen.getByTestId('settings-group-translate')).toBeInTheDocument();
    expect(screen.getByTestId('setting-filler-policy')).toBeInTheDocument();
    expect(screen.queryByText('translation style')).toBeNull();
  });

  test('speaker count and the write-into-subtitle switch come with the speaker switch', async () => {
    await mount({ typeDef: GENERATE });
    expect(screen.queryByTestId('speaker-diarization-details')).toBeNull();
    expect(screen.queryByText('Number of characters')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Separation of roles' }));
    });
    const details = screen.getByTestId('speaker-diarization-details');
    expect(within(details).getByText('Number of characters')).toBeInTheDocument();
    expect(
      within(details).getByRole('switch', { name: 'Write character tags to subtitle file' }),
    ).toBeInTheDocument();
    expect(form.getValues('speakerDiarization')).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Separation of roles' }));
    });
    expect(screen.queryByTestId('speaker-diarization-details')).toBeNull();
  });

  test('speaker models that are not installed are said next to the switch', async () => {
    speakerStatus = { installed: false, runtimeInstalled: true };
    await mount({
      typeDef: GENERATE,
      defaults: { ...FRESH, speakerDiarization: true },
    });
    expect(screen.getByText('Not ready yet')).toBeInTheDocument();
    expect(
      within(screen.getByTestId('speaker-diarization-details')).getByText(
        /The runtime library and role separation model need to be installed before starting./,
      ),
    ).toBeInTheDocument();
  });

  test('installed speaker models are a quiet badge and no warning', async () => {
    speakerStatus = { installed: true, runtimeInstalled: true };
    await mount({
      typeDef: GENERATE,
      defaults: { ...FRESH, speakerDiarization: true },
    });
    expect(screen.getByText('Runtime libraries and models are ready')).toBeInTheDocument();
    expect(screen.queryByText(/The runtime library and role separation model need to be installed before starting./)).toBeNull();
  });

  test('a file-name template is asked for only when custom naming is chosen', async () => {
    await mount({
      typeDef: GENERATE_TRANSLATE,
      defaults: {
        ...FRESH,
        sourceSrtSaveOption: 'fileName',
        targetSrtSaveOption: 'fileNameWithLang',
      },
    });
    expect(screen.queryByLabelText('Please enter the custom original subtitle file name')).toBeNull();
    expect(screen.queryByLabelText('Please enter a custom file name')).toBeNull();

    await change('sourceSrtSaveOption', 'custom');
    await change('targetSrtSaveOption', 'custom');
    expect(screen.getByLabelText('Please enter the custom original subtitle file name')).toHaveValue(
      '${fileName}.${sourceLanguage}',
    );
    expect(screen.getByLabelText('Please enter a custom file name')).toHaveValue(
      '${fileName}.${targetLanguage}',
    );
  });

  test('a source subtitle that is the deliverable cannot be left unsaved', async () => {
    await mount({
      typeDef: GENERATE,
      defaults: { ...FRESH, sourceSrtSaveOption: 'noSave' },
    });
    const row = screen.getByTestId('setting-source-save');
    expect(optionLabels(row)).not.toContain("Don't save");
    expect(selectedOption(row)).toHaveTextContent('file name');
  });

  test('the line width slider shows only for the two-line layout', async () => {
    await mount({ typeDef: GENERATE });
    expect(screen.queryByText('single line target width (Chinese plan 2)')).toBeNull();
    await change('subtitleLayout', 'two-line');
    expect(screen.getByText('single line target width (Chinese plan 2)')).toBeInTheDocument();
  });

  test('how many tasks run at once explains itself by engine, in a hint rather than on the page', async () => {
    await mount({
      typeDef: GENERATE,
      defaults: { ...FRESH, transcriptionEngine: 'fasterWhisper' },
    });
    const row = screen.getByTestId('setting-max-concurrent');
    expect(within(row).getByTestId('setting-hint')).toHaveAttribute(
      'aria-label',
      expect.stringContaining('The engines share a single local runtime'),
    );
    await change('transcriptionEngine', 'builtin');
    expect(
      within(screen.getByTestId('setting-max-concurrent')).queryByTestId(
        'setting-hint',
      ),
    ).toBeNull();
  });
});

describe('the summary strip', () => {
  test('names the scenario, counts what moved, restores it, and the panel stays open', async () => {
    await mount({
      typeDef: GENERATE,
      defaults: { ...FRESH, scenarioPreset: 'interview' },
    });
    expect(screen.getByTestId('settings-summary-scenario')).toHaveTextContent(
      'Conference interviews / Podcast',
    );
    const moved = getScenarioState(form.getValues()).groups.length;
    expect(moved).toBeGreaterThan(1);
    expect(screen.getByTestId('settings-summary-adjusted')).toHaveTextContent(
      `Adjusted ${moved} item`,
    );
    expect(screen.getByTestId('settings-expert-dot')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-summary-restore'));
    });
    expect(screen.queryByTestId('settings-summary-adjusted')).toBeNull();
    expect(screen.queryByTestId('settings-summary-restore')).toBeNull();
    expect(screen.queryByTestId('settings-expert-dot')).toBeNull();
    expect(form.getValues('maxSubtitleChars')).toBe(28);
    expect(form.getValues('subtitleOutcome')).toBe('clean');
    expect(screen.getByTestId('settings-summary-scenario')).toHaveTextContent(
      'Conference interviews / Podcast',
    );
    expect(screen.getByTestId('settings-common')).toBeInTheDocument();
  });

  test('says Customize and offers nothing to restore once the strategy was tuned by hand', async () => {
    await mount({
      typeDef: GENERATE,
      defaults: {
        ...FRESH,
        scenarioPreset: 'custom',
        subtitleOutcome: 'custom',
      },
    });
    expect(screen.getByTestId('settings-summary-scenario')).toHaveTextContent(
      'Customize',
    );
    expect(screen.queryByTestId('settings-summary-adjusted')).toBeNull();
    expect(screen.queryByTestId('settings-summary-restore')).toBeNull();
  });
});

describe('the expert page', () => {
  test('the tab shows a dot when something on that page left the scenario, and Commonly used never does', async () => {
    await mount({ typeDef: GENERATE });
    expect(screen.queryByTestId('settings-expert-dot')).toBeNull();

    await change('subtitleMaxDuration', 12);
    expect(
      within(screen.getByRole('tab', { name: /expert/ })).getByTestId(
        'settings-expert-dot',
      ),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('tab', { name: 'Commonly used' })).queryByTestId(
        'settings-expert-dot',
      ),
    ).toBeNull();
  });

  test('a change on the common page or the toolbar does not mark the expert tab', async () => {
    await mount({ typeDef: GENERATE_TRANSLATE });
    await change('subtitleTranslationStyle', 'conversational');
    await change('maxSubtitleChars', 40);
    // The strip counts both, the expert tab none.
    expect(screen.getByTestId('settings-summary-adjusted')).toHaveTextContent(
      'Adjusted 2 item',
    );
    expect(screen.queryByTestId('settings-expert-dot')).toBeNull();
  });

  test('switching pages keeps what was entered, dirty flag included', async () => {
    await mount({ typeDef: GENERATE, controlled: false });
    await openTab('expert');
    const slider = () =>
      within(screen.getByTestId('setting-subtitleMaxDuration')).getByRole(
        'slider',
      );
    expect(slider()).toHaveAttribute('aria-valuenow', '8');

    await act(async () => {
      fireEvent.keyDown(slider(), { key: 'ArrowRight' });
    });
    expect(form.getValues('subtitleMaxDuration')).toBe(8.5);
    expect(form.formState.dirtyFields.subtitleMaxDuration).toBe(true);

    await openTab('Commonly used');
    expect(screen.queryByTestId('settings-expert')).toBeNull();
    expect(form.getValues('subtitleMaxDuration')).toBe(8.5);
    expect(form.formState.dirtyFields.subtitleMaxDuration).toBe(true);

    await openTab(/expert/);
    expect(slider()).toHaveAttribute('aria-valuenow', '8.5');
  });

  test('opens on the page it is told to and reports the page the user picks', async () => {
    await mount({ typeDef: GENERATE, tab: 'expert' });
    expect(screen.getByTestId('settings-expert')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-common')).toBeNull();
    expect(screen.getByRole('tab', { name: 'expert' })).toHaveAttribute(
      'aria-selected',
      'true',
    );

    await openTab('Commonly used');
    expect(onTabChange).toHaveBeenCalledTimes(1);
    expect(onTabChange).toHaveBeenCalledWith('common');
  });

  test('on its own, comes back to the page it was closed on', async () => {
    const view = await mount({ typeDef: GENERATE, controlled: false });
    await openTab('expert');
    expect(screen.getByTestId('settings-expert')).toBeInTheDocument();

    view.rerender(
      <Harness typeDef={GENERATE} open={false} controlled={false} />,
    );
    expect(screen.queryByTestId('settings-expert')).toBeNull();
    view.rerender(<Harness typeDef={GENERATE} open controlled={false} />);
    await act(async () => {});
    expect(screen.getByTestId('settings-expert')).toBeInTheDocument();
  });

  test('groups the recognition strategy, the segmentation tuning and, for faster-whisper only, the decoding', async () => {
    await mount({ typeDef: GENERATE, tab: 'expert' });
    expect(groupIds()).toEqual([
      'settings-group-strategy',
      'settings-group-segment-tuning',
    ]);
    expect(screen.queryByText('Advanced decoding parameters')).toBeNull();

    await mount({
      typeDef: GENERATE,
      tab: 'expert',
      defaults: { ...FRESH, transcriptionEngine: 'fasterWhisper' },
    });
    expect(groupIds()).toContain('settings-group-decoding');
  });
});

describe('Identify strategies follows the engine', () => {
  test.each(['cloud', 'localCli'])(
    '%s is not asked to choose, only told why',
    async (engine) => {
      await mount({
        typeDef: GENERATE,
        tab: 'expert',
        defaults: { ...FRESH, transcriptionEngine: engine },
      });
      expect(screen.getByTestId('outcome-unsupported')).toHaveTextContent(
        'No identification strategy is used',
      );
      expect(screen.queryByTestId('setting-outcome')).toBeNull();
      expect(screen.queryByTestId('outcome-manual')).toBeNull();
      // The rest of the page is unaffected.
      expect(
        screen.getByTestId('setting-subtitleMaxDuration'),
      ).toBeInTheDocument();
    },
  );

  test('a local engine offers the three tiers and Manual adjustment, and says what the current one does', async () => {
    await mount({
      typeDef: GENERATE,
      tab: 'expert',
      defaults: { ...FRESH, transcriptionEngine: 'builtin' },
    });
    const row = screen.getByTestId('setting-outcome');
    expect(optionLabels(row)).toEqual([
      'The text is the most accurate',
      'Balanced recommendation',
      'The cleanest and most stable',
      'Manual adjustment',
    ]);
    expect(selectedOption(row)).toHaveTextContent('equilibrium');
    expect(screen.getByTestId('outcome-description')).toHaveTextContent(
      'The text is complete and clean, the timeline is stable',
    );
    expect(screen.getByTestId('outcome-description')).toHaveTextContent(
      'Suitable for most videos, if you\'re not sure, just choose it.',
    );
    expect(screen.queryByTestId('outcome-manual')).toBeNull();
  });

  test('picking another tier moves the task off its scenario, and the strip and tab say so', async () => {
    await mount({
      typeDef: GENERATE,
      tab: 'expert',
      defaults: { ...FRESH, transcriptionEngine: 'builtin' },
    });
    await act(async () => {
      fireEvent.click(
        within(screen.getByTestId('setting-outcome')).getByRole('option', {
          name: 'The cleanest and most stable',
        }),
      );
    });
    expect(form.getValues('subtitleOutcome')).toBe('clean');
    expect(screen.getByTestId('outcome-description')).toHaveTextContent(
      'Maximize the suppression of repetitive and hallucinatory subtitles',
    );
    expect(screen.getByTestId('settings-summary-scenario')).toHaveTextContent(
      'universal equilibrium',
    );
    expect(screen.getByTestId('settings-summary-adjusted')).toHaveTextContent(
      'Adjusted 1 item',
    );
    expect(screen.getByTestId('settings-expert-dot')).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('settings-summary-restore'));
    });
    expect(form.getValues('subtitleOutcome')).toBe('balanced');
    expect(screen.queryByTestId('settings-expert-dot')).toBeNull();
  });

  test('Manual adjustment turns the scenario into Customize and opens the low-level parameters', async () => {
    await mount({
      typeDef: GENERATE,
      tab: 'expert',
      defaults: { ...FRESH, transcriptionEngine: 'builtin' },
    });
    await act(async () => {
      fireEvent.click(
        within(screen.getByTestId('setting-outcome')).getByRole('option', {
          name: 'Manual adjustment',
        }),
      );
    });
    expect(form.getValues('subtitleOutcome')).toBe('custom');
    expect(form.getValues('scenarioPreset')).toBe('custom');
    const manual = screen.getByTestId('outcome-manual');
    expect(within(manual).getByText('Manually adjust parameters')).toBeInTheDocument();
    expect(within(manual).getByText('Voice activity detection (VAD)')).toBeInTheDocument();
    expect(screen.getByTestId('settings-summary-scenario')).toHaveTextContent(
      'Customize',
    );
    expect(screen.queryByTestId('settings-summary-restore')).toBeNull();
  });
});

describe('leaving Manual adjustment for a tier', () => {
  const pick = async (name: string) => {
    await act(async () => {
      fireEvent.click(
        within(screen.getByTestId('setting-outcome')).getByRole('option', {
          name,
        }),
      );
    });
  };
  /** The values Manual adjustment writes into the task. */
  const manualKnobs = [
    'maxContext',
    'useVAD',
    'reduceRepetition',
    ...TASK_VAD_FIELDS,
  ];
  /** What the recognizer is handed for the task in the form (no global overrides). */
  const effective = () => resolveEffectiveSettings(form.getValues(), {});

  test('opening Manual adjustment and changing nothing does not freeze the VAD of the tier it replaced', async () => {
    await mount({
      typeDef: GENERATE,
      tab: 'expert',
      defaults: { ...FRESH, transcriptionEngine: 'funasr' },
    });
    await pick('Manual adjustment');
    await pick('The cleanest and most stable');
    expect(form.getValues('subtitleOutcome')).toBe('clean');
    // The cleanest and most stable on a sherpa engine is the noisy-room VAD, not the equilibrium one the task came from.
    expect(effective()).toMatchObject({
      vadThreshold: 0.65,
      vadMinSpeechDuration: 400,
      vadMinSilenceDuration: 150,
    });
    for (const key of manualKnobs) expect(form.getValues(key)).toBeUndefined();
    // The scenario label stays Customize on purpose: it only goes one way.
    expect(form.getValues('scenarioPreset')).toBe('custom');
  });

  test('a slider moved on Manual adjustment does not outlive it', async () => {
    await mount({
      typeDef: GENERATE,
      tab: 'expert',
      defaults: { ...FRESH, transcriptionEngine: 'fasterWhisper' },
    });
    await pick('Manual adjustment');
    await change('vadThreshold', 0.2);
    await change('vadMinSpeechDuration', 600);
    await pick('The text is the most accurate');
    expect(form.getValues('subtitleOutcome')).toBe('accurate');
    // The text is the most accurate on faster-whisper keeps brief and quiet speech.
    expect(effective()).toMatchObject({
      vadThreshold: 0.35,
      vadMinSpeechDuration: 100,
    });
    for (const key of manualKnobs) expect(form.getValues(key)).toBeUndefined();
  });

  test('an old task that only reads as Manual adjustment from its knobs goes back to the tier too', async () => {
    // Saved before the tiers existed: no `subtitleOutcome`, a tuned context and VAD.
    await mount({
      typeDef: GENERATE,
      tab: 'expert',
      defaults: {
        ...FRESH,
        subtitleOutcome: undefined,
        transcriptionEngine: 'fasterWhisper',
        maxContext: 0,
        vadThreshold: 0.2,
      },
    });
    expect(
      selectedOption(screen.getByTestId('setting-outcome')),
    ).toHaveTextContent('Manual adjustment');
    await pick('The cleanest and most stable');
    expect(form.getValues('subtitleOutcome')).toBe('clean');
    for (const key of manualKnobs) expect(form.getValues(key)).toBeUndefined();
  });

  test('picking between the tiers leaves what the scenario set alone', async () => {
    await mount({
      typeDef: GENERATE,
      tab: 'expert',
      defaults: { ...FRESH, transcriptionEngine: 'funasr' },
    });
    await act(async () => {
      applyScenarioPreset(form, 'interview');
    });
    await pick('The text is the most accurate');
    expect(form.getValues('subtitleOutcome')).toBe('accurate');
    expect(form.getValues('vadThreshold')).toBe(0.35);
    expect(form.getValues('useVAD')).toBe(true);
    expect(form.getValues('scenarioPreset')).toBe('interview');
  });
});

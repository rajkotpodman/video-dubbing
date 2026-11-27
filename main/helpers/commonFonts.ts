/**
 * Fonts people reach for most often, in display order. Entries match a font's
 * family name or any localized family name (case-insensitive), so "PingFang SC"
 * and its localized Chinese name ("\u82F9\u65B9-\u7B80") are the same entry on every platform.
 */
export const COMMON_FONT_ORDER: string[][] = [
  ['PingFang SC', '\u82F9\u65B9-\u7B80', '\u82F9\u65B9'],
  ['Microsoft YaHei', '\u5FAE\u8F6F\u96C5\u9ED1'],
  [
    'Noto Sans CJK SC',
    'Noto Sans SC',
    'Source Han Sans SC',
    '\u601D\u6E90\u9ED1\u4F53',
  ],
  ['HarmonyOS Sans SC'],
  ['MiSans'],
  ['Alibaba PuHuiTi', '\u963F\u91CC\u5DF4\u5DF4\u666E\u60E0\u4F53'],
  ['Heiti SC', '\u9ED1\u4F53-\u7B80'],
  ['SimHei', '\u9ED1\u4F53'],
  ['Hiragino Sans GB', '\u51AC\u9752\u9ED1\u4F53\u7B80\u4F53\u4E2D\u6587'],
  ['Songti SC', '\u5B8B\u4F53-\u7B80'],
  ['SimSun', '\u5B8B\u4F53'],
  ['STSong', '\u534E\u6587\u5B8B\u4F53'],
  ['Kaiti SC', '\u6977\u4F53-\u7B80'],
  ['KaiTi', '\u6977\u4F53'],
  ['FangSong', '\u4EFF\u5B8B'],
  ['Microsoft JhengHei', '\u5FAE\u8F6F\u6B63\u9ED1\u4F53'],
  ['PingFang TC', '\u82F9\u65B9-\u7E41'],
  ['Apple SD Gothic Neo'],
  ['Malgun Gothic'],
  ['Hiragino Sans'],
  ['Yu Gothic'],
  ['Meiryo'],
  ['Helvetica Neue'],
  ['Helvetica'],
  ['Arial'],
  ['Segoe UI'],
  ['Roboto'],
  ['Inter'],
  ['Verdana'],
  ['Tahoma'],
  ['Georgia'],
  ['Times New Roman'],
  ['Impact'],
  ['Menlo'],
  ['Consolas'],
  ['Courier New'],
  ['Arial Unicode MS'],
];

const normalize = (value: string) => value.trim().toLowerCase();

/** Index in {@link COMMON_FONT_ORDER}, or undefined for a less common font. */
export function commonFontRank(names: string[]): number | undefined {
  const wanted = new Set(names.filter(Boolean).map(normalize));
  const rank = COMMON_FONT_ORDER.findIndex((entry) =>
    entry.some((name) => wanted.has(normalize(name))),
  );
  return rank >= 0 ? rank : undefined;
}

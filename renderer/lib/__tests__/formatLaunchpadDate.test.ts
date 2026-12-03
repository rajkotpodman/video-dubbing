import { formatLaunchpadDate } from '../formatLaunchpadDate';

test('formats the launchpad date in English regardless of the runtime locale', () => {
  expect(formatLaunchpadDate(new Date(2026, 10, 27, 12))).toBe(
    'Friday, November 27',
  );
});

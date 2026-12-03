export function formatLaunchpadDate(date: Date): string {
  return new Intl.DateTimeFormat('en-US', {
    calendar: 'gregory',
    day: 'numeric',
    month: 'long',
    numberingSystem: 'latn',
    weekday: 'long',
  }).format(date);
}

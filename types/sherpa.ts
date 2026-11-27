/** Local sherpa native library installation status (displayed in UI / systemInfo). */
export interface SherpaLibStatus {
  installed: boolean;
  version?: string;
  platform?: string;
  installedAt?: string;
}

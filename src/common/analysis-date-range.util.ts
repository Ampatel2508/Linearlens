/**
 * Shared "Today"/"7 Days"/"30 Days"/"90 Days" window resolution used by the
 * workspace/team/my-analysis dashboards. `tzOffsetMinutes` follows the
 * `Date.prototype.getTimezoneOffset()` convention (minutes to ADD to local
 * time to reach UTC, e.g. IST sends -330) so the frontend can pass it
 * straight through without conversion. Without it, "Today" fell back to the
 * server's UTC day boundary, which drops/misattributes calls made near
 * midnight local time for any workspace not in UTC.
 */
export interface AnalysisDateRange {
  dateLimitUtc: Date;
  startOfToday: Date;
}

export function resolveAnalysisDateRange(
  timeFilter: string,
  tzOffsetMinutes?: number,
): AnalysisDateRange {
  const now = new Date();
  const offsetMs = (tzOffsetMinutes ?? 0) * 60 * 1000;
  const localNow = new Date(now.getTime() - offsetMs);

  const startOfTodayLocal = new Date(
    Date.UTC(
      localNow.getUTCFullYear(),
      localNow.getUTCMonth(),
      localNow.getUTCDate(),
    ),
  );
  const startOfToday = new Date(startOfTodayLocal.getTime() + offsetMs);

  let dateLimitUtc: Date;
  if (timeFilter === 'Today') {
    dateLimitUtc = startOfToday;
  } else if (timeFilter === '30 Days') {
    dateLimitUtc = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  } else if (timeFilter === '90 Days') {
    dateLimitUtc = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
  } else {
    // Default: 7 Days
    dateLimitUtc = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  }

  return { dateLimitUtc, startOfToday };
}

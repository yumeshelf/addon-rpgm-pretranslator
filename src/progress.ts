export interface ProgressEvent {
  readonly percent: number;
  readonly step: string;
}

export type ProgressCallback = (event: ProgressEvent) => void;

export interface ProgressReporterOptions {
  readonly redact: (text: string) => string;
  readonly write?: (line: string) => void;
}

export const MAX_PROGRESS_STEP_LENGTH = 256;

/**
 * Creates a `json-stream` progress reporter emitting newline-delimited
 * `{"percent": 0..100, "step": "..."}` lines. Enforces redact-before-truncate
 * ordering and swallows broken-pipe sink errors so telemetry never aborts work.
 */
export function createProgressReporter(options: ProgressReporterOptions): ProgressCallback {
  const write = options.write ?? ((line: string) => {
    process.stdout.write(line);
  });

  return (event: ProgressEvent): void => {
    const percent = Number.isFinite(event.percent)
      ? Math.min(100, Math.max(0, Math.round(event.percent)))
      : 0;

    // Redact BEFORE truncating so secrets/paths straddling index 256 are never sliced unredacted
    const redacted = options.redact(event.step);
    const step =
      redacted.length > MAX_PROGRESS_STEP_LENGTH
        ? redacted.slice(0, MAX_PROGRESS_STEP_LENGTH)
        : redacted;

    const line = `${JSON.stringify({ percent, step })}\n`;
    try {
      write(line);
    } catch {
      // Non-blocking telemetry: never abort business logic on broken stdout pipe (EPIPE)
    }
  };
}

// Test helper: a Logger that keeps every entry in memory, with its level, so a test can assert levels and wording
// without reading a log file.
import type { Level, Logger } from '../../../plugins/blackduck/scripts/lib/log.mts';

export type Captured = { level: Level; msg: string; raw: boolean };

export type CaptureLogger = Logger & {
  entries: Captured[];
  /** The messages written at `level`, or all of them. */
  messages(level?: Level): string[];
  /** One line per entry, `LEVEL message`. */
  text(): string;
};

export function captureLogger(): CaptureLogger {
  const entries: Captured[] = [];
  const at = (level: Level) => async (msg: string, opts?: { raw?: boolean }) =>
    void entries.push({ level, msg, raw: opts?.raw === true });
  const logger: CaptureLogger = {
    set: { kind: 'none' },
    entries,
    error: at('ERROR'),
    warn: at('WARN'),
    info: at('INFO'),
    debug: at('DEBUG'),
    enabled: () => true,
    with: () => logger,
    moveTo: () => logger,
    messages: (level) => entries.filter((e) => !level || e.level === level).map((e) => e.msg),
    text: () => entries.map((e) => `${e.level} ${e.msg}`).join('\n'),
  };
  return logger;
}

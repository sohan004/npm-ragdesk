import type { Logger } from './types.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function createConsoleLogger(level: LogLevel = 'info'): Logger {
  const enabled = (l: LogLevel) => ORDER[l] >= ORDER[level];
  const fmt = (message: string, meta?: Record<string, unknown>) =>
    meta && Object.keys(meta).length > 0
      ? [`[chatbot] ${message}`, meta]
      : [`[chatbot] ${message}`];
  return {
    debug: (m, meta) => enabled('debug') && console.debug(...fmt(m, meta)),
    info: (m, meta) => enabled('info') && console.info(...fmt(m, meta)),
    warn: (m, meta) => enabled('warn') && console.warn(...fmt(m, meta)),
    error: (m, meta) => enabled('error') && console.error(...fmt(m, meta)),
  } as Logger;
}

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { LogCategory, LogEntry } from '../shared/types';

export class EngineLogger {
  private entries: LogEntry[] = [];
  private readonly maxEntries: number;
  private readonly logFilePath: string | null;
  private readonly listeners = new Set<(entry: LogEntry) => void>();
  private readonly registeredSecrets = new Set<string>();

  constructor(dataDir?: string, maxEntries = 500) {
    this.maxEntries = maxEntries;
    if (dataDir) {
      fs.mkdirSync(dataDir, { recursive: true });
      this.logFilePath = path.join(dataDir, 'engine-logs.ndjson');
    } else {
      this.logFilePath = null;
    }
  }

  /** Registers sensitive values (e.g. DERIV_API_TOKEN) so they are scrubbed from every message & payload. */
  registerSecret(secret: string): void {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      this.registeredSecrets.add(trimmed);
    }
  }

  onLog(listener: (entry: LogEntry) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  log(
    level: LogEntry['level'],
    category: LogCategory,
    message: string,
    data?: Record<string, unknown>
  ): LogEntry {
    const entry: LogEntry = {
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      level,
      category,
      message: this.scrubString(message),
      data: data ? this.redactSensitive(data) : undefined,
    };

    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }

    if (this.logFilePath) {
      try {
        fs.appendFileSync(this.logFilePath, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch {
        // Do not crash trading engine on log disk write error
      }
    }

    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch {
        // Listener isolation
      }
    }

    return entry;
  }

  info(category: LogCategory, message: string, data?: Record<string, unknown>): LogEntry {
    return this.log('info', category, message, data);
  }

  warn(category: LogCategory, message: string, data?: Record<string, unknown>): LogEntry {
    return this.log('warn', category, message, data);
  }

  error(category: LogCategory, message: string, data?: Record<string, unknown>): LogEntry {
    return this.log('error', category, message, data);
  }

  getRecent(limit = 100, category?: LogCategory): LogEntry[] {
    const filtered = category
      ? this.entries.filter((e) => e.category === category)
      : this.entries;
    return filtered.slice(-Math.max(1, Math.min(limit, 500))).reverse();
  }

  private scrubString(input: string): string {
    let out = input;
    for (const secret of this.registeredSecrets) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }
    return out;
  }

  private redactSensitive(obj: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else if (typeof v === 'string') {
        out[k] = this.scrubString(v);
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = this.redactSensitive(v as Record<string, unknown>);
      } else if (Array.isArray(v)) {
        out[k] = v.map((item) =>
          typeof item === 'string'
            ? this.scrubString(item)
            : item && typeof item === 'object' && !Array.isArray(item)
              ? this.redactSensitive(item as Record<string, unknown>)
              : item
        );
      } else {
        out[k] = v;
      }
    }
    return out;
  }
}

const SENSITIVE_KEY_PATTERN = /(token|secret|password|authorization|apiKey|api_key|cookie|passcode|otp)/i;

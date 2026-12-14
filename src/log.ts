const ts = (): string => new Date().toISOString();

export const log = {
  info: (...a: unknown[]): void => console.log(`[${ts()}]`, ...a),
  warn: (...a: unknown[]): void => console.warn(`[${ts()}] WARN`, ...a),
  error: (...a: unknown[]): void => console.error(`[${ts()}] ERROR`, ...a),
};

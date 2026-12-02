export function log(step: string, message: string): void {
  const time = new Date().toLocaleTimeString('pt-BR', { hour12: false });
  console.log(`[${time}] [${step.padEnd(8)}] ${message}`);
}

export async function step<T>(name: string, label: string, fn: () => Promise<T>): Promise<T> {
  const started = Date.now();
  log(name, `${label}...`);
  try {
    const result = await fn();
    log(name, `${label} ok (${Date.now() - started} ms)`);
    return result;
  } catch (error) {
    log(name, `${label} FALHOU: ${(error as Error).message}`);
    throw error;
  }
}

export const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;

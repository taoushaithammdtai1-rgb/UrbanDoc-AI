function quotaDetails(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (!/\b429\b|RESOURCE_EXHAUSTED/i.test(message)) return;
  const daily = /per[ _-]?day|daily|requests? per day/i.test(message);
  const delays = [
    message.match(/retry in\s+(\d+(?:\.\d+)?)\s*s/i)?.[1],
    message.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i)?.[1],
  ].map((value) => Number(value ?? 0));
  const seconds = Math.max(...delays);
  return {
    daily,
    seconds: Number.isFinite(seconds) ? seconds : 0,
    minute: /per[ _-]?minute|tokens? par minute/i.test(message),
  };
}

export function cloudQuotaMessage(error: unknown) {
  const quota = quotaDetails(error);
  if (!quota) return;
  if (quota.daily) return "Le quota journalier de Gemini Cloud est atteint. Réessaie après son renouvellement.";
  if (quota.minute || quota.seconds) {
    const wait = quota.seconds ? `dans environ ${Math.ceil(quota.seconds)} secondes` : "dans un instant";
    return `La limite de débit de Gemini Cloud est atteinte. Réessaie ${wait}. Pour une longue synthèse, tu peux aussi demander un seul document.`;
  }
  return "Le quota de Gemini Cloud est atteint. Vérifie les limites actives du projet dans Google AI Studio.";
}

export async function withCloudQuotaRetry<T>(
  operation: () => Promise<T>,
  onWait?: (seconds: number) => void,
  signal?: AbortSignal,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      signal?.throwIfAborted();
      const quota = quotaDetails(error);
      if (attempt >= 2 || !quota || quota.daily || !quota.seconds || quota.seconds > 20) throw error;
      const waitMs = Math.ceil(quota.seconds * 1000) + 500;
      onWait?.(Math.ceil(waitMs / 1000));
      await new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", abort);
          resolve();
        }, waitMs);
        function abort() {
          clearTimeout(timer);
          reject(signal?.reason);
        }
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }
}

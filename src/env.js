// Gemini Nano readiness gate.
// States: no-api (browser has no Prompt API) | blocked (site Permissions-Policy)
// | unavailable (device can't run it) | downloadable | downloading | available

export async function checkEnv() {
  if (!window.isSecureContext) return { status: 'no-api', detail: 'Not a secure context (HTTPS required).' };
  if (typeof LanguageModel === 'undefined') return { status: 'no-api' };
  // A site can ship `Permissions-Policy: language-model=()` and turn built-in AI off.
  if (document.featurePolicy && !document.featurePolicy.allowsFeature('language-model')) return { status: 'blocked' };
  try {
    return { status: await LanguageModel.availability() };
  } catch (e) {
    return { status: 'unavailable', detail: e.message };
  }
}

// Must be called from a user gesture (click) — model download needs activation.
export async function requestDownload(onProgress) {
  const session = await LanguageModel.create({
    signal: AbortSignal.timeout(900000), // a stalled multi-GB fetch must not hang the button forever
    monitor(m) {
      m.addEventListener('downloadprogress', (e) => onProgress?.(e.loaded));
    },
  });
  session.destroy(); // warm-up session only; real sessions are created per question
}

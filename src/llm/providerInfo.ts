// What people see of each model server: its name, its usual address, and what to do when it
// does not answer. No network here, so settings and help texts can use it freely.

export const DEFAULT_URLS: Record<string, string> = {
  ollama: 'http://localhost:11434',
  lmstudio: 'http://localhost:1234/v1',
  'openai-compatible': 'http://localhost:8080/v1',
}

const LABELS: Record<string, string> = {
  lmstudio: 'LM Studio',
  ollama: 'Ollama',
  'openai-compatible': 'OpenAI compatible',
}

/** The provider's name for people; unknown ones as they are. */
export function providerLabel(provider: string): string {
  return LABELS[provider] ?? provider
}

/** What to say when the server does not answer. Never contains the API key. */
export function unreachableHelp(cfg: { provider: string; baseURL?: string; model: string }): string {
  const url = cfg.baseURL || DEFAULT_URLS[cfg.provider] || '(default)'
  switch (cfg.provider) {
    case 'ollama':
      return [
        'Ollama is not reachable.',
        '',
        '  • Start Ollama:  ollama serve',
        '  • Pull model:    ollama pull ' + cfg.model,
        '  • URL:           ' + url,
        '',
        '  Switch provider: /config provider lmstudio',
      ].join('\n')
    case 'lmstudio':
      return [
        'LM Studio is not reachable.',
        '',
        '  • Open LM Studio and start a Local Server',
        '  • URL:  ' + url,
        '',
        '  Change URL: /config url http://localhost:1234/v1',
      ].join('\n')
    case 'openai-compatible':
      return [
        'The OpenAI compatible server is not reachable.',
        '',
        '  • Start the server, for llama.cpp: llama-server -m model.gguf --port 8080 --jinja',
        '    (vLLM, Jan or LocalAI: turn on its OpenAI API)',
        '  • URL:  ' + url,
        '',
        '  Change URL: /config url http://localhost:8080/v1',
      ].join('\n')
    default:
      return [`Connection failed (${cfg.provider}).`, '  Check URL: /config url <url>'].join('\n')
  }
}

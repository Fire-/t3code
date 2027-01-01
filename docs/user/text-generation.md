# Text generation models

T3 Code uses an LLM for lightweight background text tasks: thread titles, branch names, commit messages, PR titles/descriptions, the [memory](./memory.md) timeline, and voice transcript cleanup. Configure the default in **Settings → Threads → Text generation model** (overridable separately in **Settings → Source control & issues** and **Settings → Voice**).

By default, a coding agent handles these tasks by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

## Add a text generator

Open **Settings → Providers → Text generators → Add generator** (**Add text generator** on mobile; stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. On mobile, **Test** and **Models** are on the generator's own page; pull the list down to refresh it. An enabled generator that fails a request returns an error. Disabling or removing it can select a different provider, including a cloud model. Check the default and any source control or voice overrides before sending private text.

## Fallback model

Turn on **Settings → Threads → Text generation → Fallback text generation model** to name one model that every text task tries once when its own model is unavailable or fails, for example at a usage limit, when a generator's server is down, or after a timeout. A reply that is not valid output is not retried. With the fallback off, T3 Code moves a task to another ready provider only when its model is disabled, not installed, signed out, or out of usage before the request starts.

## Limitations

- **Review guides** always require a coding agent (Codex, Claude or Grok Build), not a text generator—choose one under **Settings → Source control & issues → Review guide model**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.

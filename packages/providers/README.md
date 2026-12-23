# @jai/providers

`packages/providers` implements model transport adapters, account-aware route discovery, and web search/fetch clients for JAI.

## Enabled in the developer preview

- **ChatGPT (OpenAI):** Connects via Sign in with ChatGPT. Credentials are stored encrypted in the host's protected storage (`accounts/` inside the profile on desktop). Routes bind to the JAI-issued registration and verified OpenAI subject. JAI uses the account's model catalog and streams stateless [Responses](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) with only the tool definitions allowed for the current turn. A request refused with HTTP 401 before streaming starts is retried once after refreshing sign-in if eligible; a second refusal asks you to reconnect from **Plugins…** (on the phone, **Settings → Providers**).
- **OpenRouter and OrcaRouter:** Connect with your own API key in the Plugins dialog (or through the independent Core key store). Keys are stored write-only in protected platform storage and authorize requests only to their own provider endpoint. Pick a router model explicitly; Automatic routing stays on subscription routes.

Route discovery results are cached for 30 seconds and cleared on sign-in, key changes, or failed turns.

## Disabled adapters in source

Claude Code and Google Antigravity CLI adapters and their synthetic unit tests remain in this package for reference and review, but **both are omitted from runtime registration in the public developer preview** pending provider-specific compliance review. JAI does not bundle either vendor's CLI binary. See [provider availability](../../docs/public/users/providers.md) for details.

## Logging and web tools

- **File logger:** When enabled in the Plugins dialog (Logger), adapters report request bodies and response streams to per-chat daily files in the profile's `logs/` directory. Tokens and API keys stay in headers or environment variables and are not passed to the logger.
- **Web search and fetch:** Web search returns up to five ranked results with titles, URLs, and snippets (queries limited to 1,500 Unicode code points; optional domain filters and time ranges). Web fetch returns Markdown in pages of up to 16,000 UTF-16 units with an opaque continuation cursor, validates hostnames and IP literals locally to reject loopback/private addresses before sending URLs to the Tavily Extract API, and makes no direct local request to the target URL.

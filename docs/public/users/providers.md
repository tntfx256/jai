# Provider availability

Providers are plugins. Open the **JAI** menu, **Plugins…**: install them on the **Marketplace** tab, then connect and manage them on the **Installed** tab. The public Marketplace is not released yet. The sections on native integrations and account setup are for advanced users.

JAI connects your own accounts or API keys. It does not sell model usage, include provider accounts or bundle OAuth client credentials. Requests, attachments and tool results may be sent to the selected model provider. Read its privacy and pricing terms before connecting an account.

## Models

| Provider    | Installed-plugin desktop                                                                                                                                              | Phone development source           |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| ChatGPT     | Install ChatGPT from Marketplace, then sign in with an eligible ChatGPT account. Background requests require a separate session-specific grant, which can be revoked. | Interactive account requests only. |
| OpenRouter  | Install the provider from Marketplace, then add your own API key. Requests may be billed by OpenRouter.                                                               | Your own API key.                  |
| OrcaRouter  | Install the provider from Marketplace, then add your own API key. Requests may be billed by OrcaRouter.                                                               | Your own API key.                  |
| Claude Code | Local developer adapter only; public listing pending compliance review.                                                                                               | Unavailable.                       |
| Antigravity | Local developer adapter only; public listing pending compliance review.                                                                                               | Unavailable.                       |

Externally triggered email runs cannot use ChatGPT plan requests, including through agent descendants and retries. Background work does not automatically fall back to a billed key when a plan route is unavailable. See [privacy](../../../PRIVACY.md) for the data flow and [development](../developers/development.md) for local setup and test fixtures. Provider access depends on account eligibility and applicable conditions. See [Sign in with ChatGPT Terms](https://openai.com/policies/sign-in-with-chatgpt-terms/), [OpenRouter Terms](https://openrouter.ai/terms) and [OrcaRouter](https://www.orcarouter.ai/).

## Connected accounts

Google and Microsoft account integrations are separate from model routes. The desktop requires a local app registration owned by the installing user. No shared OAuth clients are provided. Create and configure the credentials using the relevant provider's developer portal, then follow [local account setup](../developers/development.md#local-account-setup). Enable the account APIs and permissions actually required by the features in use. Review account consent and any organizational restrictions before authenticating. Gmail, Calendar and Tasks use Google OAuth. Outlook, Calendar and To Do use Microsoft Graph delegated access. Read the [Google desktop OAuth documentation](https://developers.google.com/identity/protocols/oauth2/native-app) and [Microsoft app registration documentation](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app). Live setup depends on your own provider app registration and account permissions.

## Local native model integrations

The source tree includes local CLI adapters and synthetic integration tests. The developer-reviewed provider configuration selects the exact installed adapter, native executable and authentication mode. See [developer-reviewed providers](../developers/development.md#developer-reviewed-providers). JAI does not bundle either vendor's CLI binary or proprietary runtime. The Apache-2.0 grant covers the JAI implementation within the scope of its license and notices. It does not grant rights to vendor software, trademarks, accounts or service entitlements.

An adapter is a source contribution separate from permission to run a vendor's service through it. The public catalog excludes Claude and Antigravity pending the release-specific review. Before enabling either adapter, independently review its authentication, runtime, billing, account handling, branding and exact usage mode against current provider terms and verify the resulting application with the provider-specific controls. Claude Code's conditions distinguish embedding an unmodified CLI from using plan credentials on users' behalf. Antigravity permits certain uses of its official runtime but restricts direct reuse of its entitlement credentials and raw-model proxying. See [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) and [Antigravity FAQ](https://antigravity.google/docs/faq/). Public availability requires review and any required provider authorization.

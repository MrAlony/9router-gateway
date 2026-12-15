# Global inference gateway

Set the optional NINEROUTER_INFERENCE_GATEWAY_URL environment variable in the process that launches 9Router. It accepts a loopback HTTP API base for a gateway on a separate port. Leave it empty to use normal routing.

9Router appends the incoming API path and asks the gateway to forward the request back to the same 9Router instance. The return request carries a one-time authorization value. 9Router restores the original request authentication before model selection. Keep the gateway configured to preserve the return authorization. Models, credentials, aliases, and combos are still managed in 9Router.

## Local configuration

For example, a compatible local gateway listening on port 19000 and exposing a prefix at /gateway would use this Windows PowerShell configuration.

    $env:NINEROUTER_INFERENCE_GATEWAY_URL = 'http://127.0.0.1:19000/gateway'

Set the variable before launching 9Router and restart any existing MITM bridge from this instance. Clients continue to use their existing 9Router base URL. Under this setting, MITM mappings target the current local 9Router instance. Requests that the MITM bridge would send directly to the original provider are rejected for recognized inference paths and unrecognized non-read methods. Antigravity's account setup, model discovery, and experiment discovery RPCs reach Google's original host over verified TLS. Some IDE operations that rely on native passthrough may still fail.

For Sleev, the documented custom-provider base URL has this shape. The harness ID is part of local configuration, and 9Router appends /v1 or /v1beta itself.

    http://127.0.0.1:17321/sleev/<harness-id>/http://127.0.0.1:20128

See [Sleev's custom-provider documentation](https://sleev.ai/docs/config/custom-providers). Verify that the chosen Sleev harness accepts the relevant API formats, relays authorization to the loopback upstream, and processes a multi-turn conversation. The repository smoke test uses a simulated gateway. It makes no calls to live model providers.

When the gateway is unavailable, inference APIs return an error and do not contact a model provider. Model discovery remains available. API formats the gateway cannot process may return an error even if the model is configured in 9Router. Management traffic and provider credential probes follow their existing management paths. The translator's direct provider send is blocked in gateway mode.

## Fork releases

The release workflow tracks the official 9Router npm release and merges the matching upstream tag into the selected fork branch in CI. A merge conflict or a failed build or test stops it before publication. The currently published fork package stays available. Resolve conflicts on the fork branch and rerun the workflow. Schedule runs require the workflow on the fork's default branch and Actions enabled.

In the fork repository, set GATEWAY_NPM_PACKAGE to a scoped npm package under a namespace you control. Set GATEWAY_NPM_TOKEN to an npm publish credential authorized for that package. The workflow builds a separate package with the 9router-gateway command. The dashboard checks that scoped package for updates and installs it when you select Update. Source checkouts use the upstream package identity until packaged for the fork.

The fork CLI defaults to a data directory based on its scoped package's unqualified name. Use a different HTTP port while the official installation is running. For a cutover that preserves your existing client configuration, stop the official instance before starting the fork on its port. If you choose to take over the existing configuration, back up the original data directory and point DATA_DIR at the intended copy. Keep the gateway environment variable in the fork's launch environment across restarts.

## Verification

    node --test tests/unit/inference-gateway.test.mjs
    npm run build
    node tests/inference-gateway-smoke.mjs

For a CLI package build, run the same smoke test with cli/app as its argument. Build and smoke-test processes should use isolated data directories. The smoke test creates its fixture data under .scratch.

To test with a running local Sleev gateway and an isolated mock model provider, set the optional test template in the same PowerShell session. The test replaces {router} with its temporary 9Router address.

    $env:NINEROUTER_TEST_GATEWAY_TEMPLATE = 'http://127.0.0.1:17321/sleev/opencode/{router}'
    node tests/inference-gateway-smoke.mjs cli/app

The live test covers streaming Chat Completions, Responses, Anthropic Messages, Gemini, and the mapped MITM handler. It leaves Sleev running. The default simulated-gateway test checks that inference stops if the gateway goes offline.

## Antigravity worker policy

The optional Antigravity PreToolUse hook in integrations/antigravity/subagent-policy.cjs controls tool-driven subagent launches before the request reaches 9Router. With the fork running and Antigravity DNS enabled, run the setup command from this checkout. This example uses PowerShell and the default data directory for the 9router-gateway package.

    node integrations/antigravity/setup-workers.cjs --data-dir "$env:APPDATA\9router-gateway" --worker-model "cx/gpt-6-luna(xhigh)" --map-hydrogen-xhigh

The command registers the global hook, preserves existing policy choices, and configures the worker mappings in the running fork. Choose a worker model locally. Omit --map-hydrogen-xhigh to leave the visible XHigh slot at its existing mapping. The policy file is read on each worker launch.

Set subagentsEnabled to false to block worker launches. Add a name such as research to disabledTypes to block that worker type. Set browserEnabled to true to permit browser launches and browser tool calls. The default workerTier of flash reserves the Antigravity Flash mappings for the configured worker model. Set those mappings to the desired 9Router model. If a main conversation also selects a reserved Flash slot, it uses the same mapping. Other main model slots retain their own mappings.

Antigravity sends delegated and tiered requests using explicit wire IDs such as gemini-4-hydrogen-tiered-high and gemini-4-hydrogen-tiered-xhigh. Map those exact IDs in the Antigravity MITM alias settings as well. The generic dashboard may only show the standard model slots, but the Antigravity alias API stores explicit wire IDs alongside them. Unmapped Antigravity IDs are blocked in gateway mode rather than passed through to Google. Set the target to cx/gpt-6-luna(xhigh) to override the worker's incoming thinking configuration and send reasoning.effort xhigh to Codex.

### Antigravity context-window override

Each model slot in the Antigravity MITM card has an optional **Advertised context window** field (tokens). Set it to the context capacity that matches the model routed by that slot, then save mappings. On `fetchAvailableModels`, the MITM bridge changes that slot's catalog `maxTokens` (and already-present input-limit fields) so Antigravity sees the configured capacity. Leave the field blank to preserve Google's current catalog value. Different slots can use different capacities, including tiered/delegated slots.

This is catalog metadata only: it does not resize the provider model, truncate prompts, or force a particular compaction policy. Antigravity clients may apply their own auto-compaction threshold separately from advertised capacity; therefore this can fix metadata-driven context/compaction mismatches but cannot guarantee a client will compact at exactly that number. Configure a conservative value no larger than the actual upstream model's supported input context. Overrides are stored with Antigravity's existing MITM aliases, so old alias data and unset slots remain unchanged.

See [Antigravity hooks](https://antigravity.google/docs/hooks/) for the global configuration location and the PreToolUse matcher.

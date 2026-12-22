require('dotenv').config();

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}. Check your .env file (see .env.example).`);
  return v;
}

// Guards against a leftover placeholder string (e.g. "<TBD — ...>") being
// treated as "configured" just because it's truthy — several soft-optional
// blocks below gate `enabled` on a real http(s) URL being present.
function isHttpUrl(value) {
  if (!value) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

// Multiple SQL logical servers, one per Azure region you've set up, so
// masteradmin can pick where a new company's database gets created.
// AZURE_SQL_REGIONS is optional JSON, e.g.:
//   [{"key":"eastus","label":"East US","server":"ogtrack-sql-eastus.database.windows.net"}]
// Each entry can optionally override user/password; otherwise it reuses the
// main AZURE_SQL_USER/PASSWORD (the normal case when one admin login was
// used to create every regional server).
function buildSqlRegions() {
  const regions = {
    default: {
      key: 'default',
      label: process.env.AZURE_SQL_DEFAULT_REGION_LABEL || 'Default',
      server: required('AZURE_SQL_SERVER'),
      user: required('AZURE_SQL_USER'),
      password: required('AZURE_SQL_PASSWORD'),
    },
  };
  if (process.env.AZURE_SQL_REGIONS) {
    try {
      const extra = JSON.parse(process.env.AZURE_SQL_REGIONS);
      extra.forEach(r => {
        if (!r.key || !r.server) return;
        regions[r.key] = {
          key: r.key,
          label: r.label || r.key,
          server: r.server,
          user: r.user || regions.default.user,
          password: r.password || regions.default.password,
        };
      });
    } catch (e) {
      console.error('[config] AZURE_SQL_REGIONS is not valid JSON, ignoring:', e.message);
    }
  }
  return regions;
}

module.exports = {
  sql: {
    server: required('AZURE_SQL_SERVER'),
    port: parseInt(process.env.AZURE_SQL_PORT || '1433', 10),
    user: required('AZURE_SQL_USER'),
    password: required('AZURE_SQL_PASSWORD'),
    encrypt: (process.env.AZURE_SQL_ENCRYPT || 'true') === 'true',
    trustServerCertificate: (process.env.AZURE_SQL_TRUST_SERVER_CERT || 'false') === 'true',
    coreDatabase: process.env.AZURE_SQL_CORE_DB || 'OGCore',
    regions: buildSqlRegions(),
  },
  app: {
    port: parseInt(process.env.PORT || '3000', 10),
    qrSecret: process.env.QR_SECRET || 'ogtrack-qr-att-2024',
    jwtSecret: required('JWT_SECRET'),
    // Refresh tokens (fixes the "forced re-login once the access token
    // expires" issue — there was no refresh mechanism at all before).
    // Deliberately falls back to a value DERIVED from JWT_SECRET (not the
    // same literal string) rather than required()'ing a brand-new env var —
    // every existing deployment keeps working unchanged after a deploy, with
    // no new required setup step. Set JWT_REFRESH_SECRET explicitly later
    // for a truly independent secret; this fallback is still a different
    // value from jwtSecret, not a reuse of it.
    jwtRefreshSecret: process.env.JWT_REFRESH_SECRET || `${required('JWT_SECRET')}::refresh-v1`,
    bcryptRounds: parseInt(process.env.BCRYPT_ROUNDS || '10', 10),
    // This server's own public base URL — same env var/fallback
    // drugAssist.widgetBaseUrl below already reads; pulled up here as a
    // shared, generically-named constant so the MCP connector's OAuth
    // discovery docs (src/routes/mcpOauth.js) don't read the env var a
    // second time under a different name.
    publicBaseUrl: process.env.OGTRACK_PUBLIC_BASE_URL
      || 'https://og-track-backend-c9ergsc8fchygmez.centralindia-01.azurewebsites.net',
  },
  // AIDA roadmap item 21 — security hardening. CORS used to be wide open
  // (`cors()` with no options at all, reflecting any origin); this locks it
  // to the real production frontend plus any Azure Static Web Apps PR
  // preview deploy (a per-PR random subdomain under azurestaticapps.net —
  // see getSwaPreviewUrl's own comment in codingAgent/github.js for the exact
  // hostname shape), matched by the `.azurestaticapps.net` suffix rather than
  // an exact per-PR string since that subdomain is random per PR. Extra
  // origins (e.g. a future additional frontend) can be added via the env var
  // without a code change.
  security: {
    corsAllowedOrigins: (process.env.CORS_ALLOWED_ORIGINS || 'https://aida.sanj.co')
      .split(',').map((s) => s.trim()).filter(Boolean),
    corsAllowedOriginSuffixes: ['.azurestaticapps.net'],
  },
  // AIDA (AI orchestration layer) — deliberately NOT validated via required()
  // like the rest of config: the app must keep booting for every existing
  // tenant even if AIDA hasn't been configured yet. Routes check
  // config.aida.enabled themselves and return 503 rather than crashing here.
  //
  // Provider is picked via AIDA_PROVIDER (one of 'anthropic' | 'openai' |
  // 'groq' | 'openrouter' | 'gemini', defaults to anthropic) — src/aida/
  // engine.js dispatches to the matching adapter under src/aida/providers/.
  // This only sets the PROCESS-WIDE default; any of the five can also be
  // picked per-request (see POST /chat's provider/model fields). Only
  // whichever provider(s) actually have their own API key set are usable —
  // GET /aida/models' `providers` list filters to those automatically.
  aida: (() => {
    const provider = (process.env.AIDA_PROVIDER || 'anthropic').toLowerCase();
    // Both keys are kept available regardless of which provider is the
    // process-wide default — a per-conversation override (see engine.js's
    // getProvider(providerName)) needs to actually reach the OTHER
    // provider's real client, not just read whichever single key happened
    // to be selected at boot. `apiKey` stays as the default-provider's key,
    // unchanged, for anything still reading it directly (e.g. the
    // config.aida.enabled gate below).
    const anthropicApiKey = process.env.ANTHROPIC_API_KEY || null;
    const openaiApiKey = process.env.OPENAI_API_KEY || null;
    // Groq/OpenRouter/Gemini keys don't exist in any environment yet (added
    // 2026-09-24, code-first per explicit instruction) — these will read
    // null until the corresponding env var is actually set, at which point
    // `enabled` in GET /aida/models' `providers` filter picks them up
    // automatically, no further code change needed.
    const groqApiKey = process.env.GROQ_API_KEY || null;
    const openrouterApiKey = process.env.OPENROUTER_API_KEY || null;
    const geminiApiKey = process.env.GEMINI_API_KEY || null;
    const apiKey = provider === 'openai' ? openaiApiKey : anthropicApiKey;
    // Per-provider defaults, independent of whichever provider is the
    // process-wide default — config.aida.model (below) can hold an OpenAI
    // model name while provider='openai' is the default, so a per-message
    // override to 'anthropic' must NOT fall back to that value.
    const defaultModels = {
      anthropic: 'claude-sonnet-5',
      openai: 'gpt-4o',
      groq: 'llama-3.3-70b-versatile',
      openrouter: 'moonshotai/kimi-k2',
      gemini: 'gemini-3.8-flash',
    };
    const defaultModel = defaultModels[provider];
    return {
      provider,
      enabled: !!apiKey,
      apiKey,
      anthropicApiKey,
      openaiApiKey,
      groqApiKey,
      openrouterApiKey,
      geminiApiKey,
      model: process.env.AIDA_MODEL || defaultModel,
      defaultModels,
      // Selectable models per provider — what the chat UI's provider/model
      // dropdown offers (AIDA roadmap item 1). Anthropic + OpenAI lists
      // confirmed live via a real API round-trip on 2026-09-24 (see
      // providers/openai.js's history). Groq/OpenRouter/Gemini lists were
      // sourced from each provider's own live docs the same day but NOT yet
      // round-tripped against a real key (none exists yet — these were
      // built ahead of getting the keys, per explicit instruction). Treat
      // these three lists as "best known as of build time, not hands-on
      // verified" until someone actually adds the real keys and confirms.
      models: {
        anthropic: [
          { id: 'claude-sonnet-5', label: 'Sonnet 5' },
          { id: 'claude-opus-5', label: 'Opus 5' },
          { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
          { id: 'claude-fable-5-1', label: 'Fable 5.1' },
        ],
        openai: [
          { id: 'gpt-4o', label: 'GPT-4o' },
          { id: 'gpt-4o-mini', label: 'GPT-4o Mini' },
          { id: 'gpt-5', label: 'GPT-5' },
          { id: 'gpt-5-mini', label: 'GPT-5 Mini' },
          { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
        ],
        // Free tier available (rate-limited) — hosts open-weight models,
        // OpenAI-compatible API. Confirmed against console.groq.com/docs/models.
        groq: [
          { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B' },
          { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B (fast)' },
          { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B' },
          { id: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B (fast)' },
        ],
        // One key, many underlying providers — includes Kimi (Moonshot),
        // DeepSeek, Llama, and several genuinely free-tier models. OpenAI-
        // compatible API. Some model ids on OpenRouter have a ":free" variant
        // when the underlying provider sponsors one — check openrouter.ai/models
        // for current availability before relying on that for a specific id.
        openrouter: [
          { id: 'moonshotai/kimi-k2', label: 'Kimi K2 (Moonshot)' },
          { id: 'deepseek/deepseek-chat', label: 'DeepSeek Chat' },
          { id: 'meta-llama/llama-3.3-70b-instruct', label: 'Llama 3.3 70B' },
        ],
        // NOT OpenAI-compatible — has its own real adapter (providers/gemini.js).
        // Has a genuinely free tier (rate-limited). Confirmed against
        // ai.google.dev/gemini-api/docs/models.
        gemini: [
          { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
          { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite' },
          { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro (Preview)' },
        ],
      },
      maxToolIterations: parseInt(process.env.AIDA_MAX_TOOL_ITERATIONS || '4', 10),
      sessionTtlMs: parseInt(process.env.AIDA_SESSION_TTL_MINUTES || '120', 10) * 60 * 1000,
      maxHistoryMessages: parseInt(process.env.AIDA_MAX_HISTORY_MESSAGES || '20', 10),
      // Real-time voice pipeline toggles — all default to the new behavior,
      // but every one of these can be flipped back to the legacy behavior
      // via env var with no code change (see docs/AIDA_VOICE_UPGRADE.md).
      streamingEnabled: (process.env.AIDA_STREAMING_ENABLED || 'true') === 'true',
      interruptionEnabled: (process.env.AIDA_INTERRUPTION_ENABLED || 'true') === 'true',
      emotionEnabled: (process.env.AIDA_EMOTION_ENABLED || 'true') === 'true',
      debugLatency: (process.env.AIDA_DEBUG_LATENCY || 'false') === 'true',
      // Internal loopback base URL AIDA uses to call OG Track's OWN REST API —
      // this is what makes "never touch the DB directly" real: every tool
      // executes as a normal HTTP call through the same Express app, so it
      // goes through the same resolveTenant/requireModule gates as any browser
      // request. Override if the app is behind a reverse proxy internally.
      internalBaseUrl: process.env.AIDA_INTERNAL_BASE_URL || `http://127.0.0.1:${parseInt(process.env.PORT || '3000', 10)}`,
      // Lightweight repo-diagnosis capability (src/aida/jobs/jobKinds/devDiagnose.js):
      // clone + read-only source scan + LLM report, no code execution, no sandbox —
      // an interim step before the full sandboxed dev/deploy pipeline from the AIDA
      // power-tier plan. githubToken is only needed for PRIVATE repos; authorizedRepos
      // is a hard allowlist checked both at tool-call time and again inside the job
      // itself (defense in depth) — nothing outside this list can ever be cloned.
      githubToken: process.env.AIDA_GITHUB_TOKEN || null,
      authorizedRepos: (process.env.AIDA_AUTHORIZED_REPOS || '')
        .split(',').map((s) => s.trim()).filter(Boolean),
      // The backend's "preview" deployment slot (see .github/workflows/
      // preview_og-track-backend.yml) — a FIXED, always-known URL, unlike the
      // frontend's per-PR Azure Static Web Apps preview hostname (which is
      // unpredictable and has to be fetched from GitHub after the fact — see
      // devFix.js/getSwaPreviewUrl). Any push to a non-main branch already
      // auto-deploys there, so a dev_repo_fix job against the backend repo
      // can report this URL immediately, with no polling needed.
      previewBackendUrl: process.env.AIDA_PREVIEW_BACKEND_URL || null,
      // Coding agent (src/aida/codingAgent/) — the "AIDA writes and tests
      // actual code" capability (phase 1: weekly self-diagnose-and-fix; see
      // docs/AIDA_PHASE1_SELF_FIX_PLAN.md). Deliberately its OWN provider
      // setting, independent of `provider`/`apiKey` above (AIDA's normal
      // chat) — starts on OpenAI (temporary, reuses the existing
      // OPENAI_API_KEY) and is meant to move to Anthropic later via
      // AIDA_CODING_AGENT_PROVIDER=anthropic + ANTHROPIC_API_KEY alone, no
      // code change, once that key exists. githubToken here is separately
      // write-scoped (Contents + Pull requests only) — never reuses
      // AIDA_GITHUB_TOKEN above, which stays read-only for dev_repo_diagnose.
      codingAgent: (() => {
        const provider = (process.env.AIDA_CODING_AGENT_PROVIDER || 'openai').toLowerCase();
        const apiKey = provider === 'openai' ? (process.env.OPENAI_API_KEY || null) : (process.env.ANTHROPIC_API_KEY || null);
        const defaultModel = provider === 'openai' ? 'gpt-4o' : 'claude-sonnet-5';
        return {
          provider,
          enabled: !!apiKey,
          apiKey,
          model: process.env.AIDA_CODING_AGENT_MODEL || defaultModel,
          githubToken: process.env.AIDA_CODING_AGENT_GITHUB_TOKEN || null,
        };
      })(),
      // AIDA roadmap item 7 — website inspection → 1:1 replica or redesign.
      // A hosted browser-automation API (Browserless), not a self-hosted
      // Playwright/Chromium — confirmed live that the coding-agent sandbox
      // runs directly in Azure App Service's own default Node runtime (see
      // codingAgent/sandbox.js's comment re: git being missing there), a
      // minimal image known not to carry the graphics/rendering system
      // libraries headless Chromium needs and which can't have packages
      // installed onto it (no root, no apt-get) — so self-hosting was ruled
      // out without spending the spike on it. See codingAgent/browserless.js.
      browserless: (() => {
        const apiKey = process.env.BROWSERLESS_API_KEY || null;
        return {
          enabled: !!apiKey,
          apiKey,
          baseUrl: process.env.BROWSERLESS_BASE_URL || 'https://production-sfo.browserless.io',
        };
      })(),
      // AIDA roadmap item 17 — relocates ONLY the coding agent's sandbox
      // EXECUTION (file I/O, npm install/test, git commit/push) from this
      // Azure process onto a separate VPS reached over HTTPS, for
      // dev_repo_fix jobs only. The decision/orchestration loop (this
      // process, jobRunner.js, the provider files) never moves — only what
      // tools.js's functions and github.js's commitAll/pushBranch DO
      // internally changes when a sandbox is VPS-backed (see
      // codingAgent/vpsBridgeClient.js). Deliberately its own secret, never
      // reused from any other integration's token.
      vpsBridge: (() => {
        const secret = process.env.VPS_BRIDGE_SECRET || null;
        const baseUrl = process.env.VPS_BRIDGE_BASE_URL || null;
        return { enabled: !!(secret && baseUrl), secret, baseUrl };
      })(),
      // AIDA roadmap item 20 — swaps WHO writes the code for a VPS-backed
      // dev_repo_fix job: instead of this process's own hand-rolled
      // Anthropic tool-use loop (providers/anthropic.js), the real Claude
      // Code CLI runs headlessly inside its own container on the VPS,
      // against the exact same sandbox vps-bridge already cloned (shared via
      // a Docker volume both containers mount). Only ever consulted when
      // vpsBridge is ALSO enabled and that specific job's sandbox is
      // VPS-backed — never a global switch, never touches create_module or
      // the actionFastLane path (see devFix.js). Its own dedicated secret,
      // never reused from vpsBridge's.
      vpsCodingAgent: (() => {
        const secret = process.env.VPS_CODING_AGENT_SECRET || null;
        const baseUrl = process.env.VPS_CODING_AGENT_BASE_URL || null;
        return { enabled: !!(secret && baseUrl), secret, baseUrl };
      })(),
      // AIDA roadmap item 11 — real web search (src/aida/tools/webResearch.js's
      // search_web tool). Brave was the original pick but its free tier was
      // discontinued since that plan was written — Tavily instead (built for
      // LLM-agent use cases, similar pricing, no surprise rug-pull risk right
      // now). Soft-optional like every other integration here.
      tavily: (() => {
        const apiKey = process.env.TAVILY_API_KEY || null;
        return {
          enabled: !!apiKey,
          apiKey,
          baseUrl: process.env.TAVILY_BASE_URL || 'https://api.tavily.com',
        };
      })(),
      // Phase 2 of the power-tier plan — "AIDA, create me a module." Builds
      // across the SAME two repos every time (unlike dev_repo_fix, which
      // takes a repo per chat call), so they're configured once here rather
      // than passed in chat. insertOnlyFiles are the narrow, named
      // exceptions to "new files only" (see moduleGuardrails.js) — files the
      // agent may ADD lines to (a new require, a new app.use(...), a new
      // MODULE_TO_SCRIPT map entry) but never change or remove a line from.
      // frontendInsertOnlyFiles starts empty because the frontend repo's own
      // registration point (routing/nav config) isn't confirmed yet — until
      // it's added here, the agent describes that step in its summary for a
      // human to do by hand instead of touching it directly.
      moduleBuilder: (() => {
        // Staging DB reuses the SAME Azure SQL server/user/password already
        // configured above for the real app (AZURE_SQL_*) by default — it's
        // one more database on that server, not a separate credential to
        // provision and manage. Override the individual pieces only if the
        // staging DB should live somewhere else entirely.
        const stagingDb = {
          server: process.env.AIDA_STAGING_SQL_SERVER || process.env.AZURE_SQL_SERVER || null,
          port: parseInt(process.env.AIDA_STAGING_SQL_PORT || process.env.AZURE_SQL_PORT || '1433', 10),
          user: process.env.AIDA_STAGING_SQL_USER || process.env.AZURE_SQL_USER || null,
          password: process.env.AIDA_STAGING_SQL_PASSWORD || process.env.AZURE_SQL_PASSWORD || null,
          database: process.env.AIDA_STAGING_SQL_DATABASE || null, // the one value that MUST be its own — never reuse OGCore's own database name here
        };
        const backendRepo = process.env.AIDA_MODULE_BACKEND_REPO || null; // "owner/repo"
        const frontendRepo = process.env.AIDA_MODULE_FRONTEND_REPO || null; // "owner/repo"
        // Must match scripts/provisionStagingDb.js's AIDA_STAGING_COMPANY_SLUG
        // default — createModule.js auto-enables each new module for this one
        // company (never a real tenant) so a preview doesn't need a manual
        // "enable this module" step every single time, on top of the manual
        // frontend-wiring step that already exists.
        const previewCompanySlug = process.env.AIDA_STAGING_COMPANY_SLUG || 'aida-preview';
        return {
          previewCompanySlug,
          backendRepo,
          frontendRepo,
          stagingDb,
          insertOnlyFiles: {
            backend: ['src/server.js', 'src/utils/provisioning.js'],
            frontend: (process.env.AIDA_MODULE_FRONTEND_INSERT_ONLY_FILES || '')
              .split(',').map((s) => s.trim()).filter(Boolean),
          },
          enabled: !!(backendRepo && frontendRepo && stagingDb.server && stagingDb.database),
        };
      })(),
      // Voice (src/aida/voice/) — ElevenLabs TTS, chunked over the existing
      // socket.io connection. Soft-optional like the rest of this block:
      // enabled only when both an API key AND a voice id are set, so a
      // POST /chat with voice:true silently stays text-only otherwise
      // rather than erroring.
      //
      // Briefly switched to OpenAI TTS (gpt-4o-mini-tts) 2026-10-26, reverted
      // same day — live side-by-side testing on this exact server found
      // OpenAI's first-byte latency (~700ms-2.2s) noticeably WORSE than
      // ElevenLabs' realtime model (~300ms, per this file's own prior
      // measurement below), and the voice quality itself wasn't liked
      // either. src/aida/voice/openaiTtsClient.js is left on disk, unused,
      // in case this is ever worth revisiting (e.g. if OpenAI's TTS models
      // improve, or a future need to drop a second vendor outweighs the
      // latency/quality cost measured here).
      voice: (() => {
        const apiKey = process.env.ELEVENLABS_API_KEY || null;
        const voiceId = process.env.ELEVENLABS_VOICE_ID || null;
        return {
          enabled: !!apiKey && !!voiceId,
          apiKey,
          voiceId,
          modelId: process.env.ELEVENLABS_MODEL_ID || 'eleven_flash_v2_5',
          // Fillers are pre-cached (synthesized once, at server startup or on
          // first use — never live, on the critical path of a real reply), so
          // they're the one place a slower, more expressive model costs
          // nothing in real-time latency. Defaults to eleven_v3 (confirmed
          // live: it accepts bracket audio tags like [sighs]/[gasps] — 1.7s
          // vs. the realtime model's 0.3s per phrase, fine for a one-time
          // warm-up, would be a real problem for a live reply chunk, which is
          // why the live reply path stays on `modelId` above, untouched).
          fillerModelId: process.env.ELEVENLABS_FILLER_MODEL_ID || 'eleven_v3',
          outputFormat: process.env.ELEVENLABS_OUTPUT_FORMAT || 'mp3_44100_128',
          maxConcurrentChunks: parseInt(process.env.ELEVENLABS_MAX_CONCURRENT_CHUNKS || '2', 10),
          maxCharsPerReply: parseInt(process.env.ELEVENLABS_MAX_CHARS_PER_REPLY || '2000', 10),
          // Playback pace — ElevenLabs defaults to 1.0 (their "natural" pace),
          // which read as too fast in practice. Tunable without a code change.
          speed: parseFloat(process.env.ELEVENLABS_SPEED || '0.92'),
          // How long to wait for real speech to start before playing a cached
          // "thinking" filler (src/aida/voice/fillerPhrases.js). Measured
          // live against the real OpenAI+ElevenLabs path: first-token time
          // alone is typically 1100-2400ms, so a filler threshold has to sit
          // well below that to actually mask the wait rather than trail it —
          // 400ms means the filler wins the race on nearly every turn, which
          // is the intended behavior (see "CRITICAL FILLER TIMING" — the
          // goal is AIDA saying *something* almost immediately, not silence
          // followed eventually by the real answer).
          fillerDelayMs: parseInt(process.env.AIDA_FILLER_DELAY_MS || process.env.AIDA_VOICE_FILLER_DELAY_MS || '400', 10),
          fillerEnabled: (process.env.AIDA_FILLER_ENABLED || 'true') === 'true',
          // Minimum gap between two fillers in the SAME session (keyed by
          // the per-user voice-chunk event name, so it persists across the
          // whole session, not just one conversation) — short enough that a
          // normal conversational back-and-forth still hears one occasionally,
          // long enough that two messages sent seconds apart don't both get one.
          fillerCooldownMs: parseInt(process.env.AIDA_FILLER_COOLDOWN_MS || '6000', 10),
          // Hard ceiling on ONE chunk's ElevenLabs round trip (connect through
          // full body read). Found live in production testing: a stalled
          // connection with no error and no data ever arriving left a turn
          // hanging forever — no audio, no error event, nothing. Real
          // synthesis for one sentence-chunk was consistently well under 4s
          // in testing, so this should never fire under normal conditions.
          ttsTimeoutMs: parseInt(process.env.AIDA_TTS_TIMEOUT_MS || '15000', 10),
        };
      })(),
      // Speech-to-text for POST /aida/voice-input (src/aida/voice/speechToText.js).
      // Deliberately reads OPENAI_API_KEY directly rather than config.aida.apiKey
      // above — Whisper is OpenAI-specific regardless of which provider is
      // selected for AIDA's chat replies (AIDA_PROVIDER may be 'anthropic' while
      // an OpenAI key still exists purely for transcription, or vice versa).
      speechToText: (() => {
        const apiKey = process.env.OPENAI_API_KEY || null;
        return {
          enabled: !!apiKey,
          apiKey,
          // gpt-4o-mini-transcribe measured live (self-generated sample audio,
          // repeated calls) at ~2.2x faster than whisper-1 (~930ms vs ~2100ms
          // average) with identical transcription output in testing — a real,
          // unconditional win for voice-input latency. Override to whisper-1
          // (or gpt-4o-transcribe, in between the two on both speed and cost)
          // if you need whisper-1's specific behavior for some reason.
          model: process.env.AIDA_STT_MODEL || 'gpt-4o-mini-transcribe',
        };
      })(),
      // Master-admin-only long-term memory (src/aida/memory.js) — distilled
      // facts AIDA saves/recalls across conversations, backed by OGCore's
      // aida_memories table. AIDA_MEMORY_RETENTION picks a global tier:
      // '1y' | '2y' | 'lifetime' | 'none' (default — feature fully off,
      // matches every existing deployment until this is deliberately turned
      // on). retentionDays is null for 'lifetime' (no cutoff, keep forever).
      memory: (() => {
        const tier = (process.env.AIDA_MEMORY_RETENTION || 'none').toLowerCase();
        const TIERS = { '1y': 365, '2y': 730, lifetime: null };
        const recognized = Object.prototype.hasOwnProperty.call(TIERS, tier);
        if (tier !== 'none' && !recognized) {
          console.error(`[config] AIDA_MEMORY_RETENTION="${tier}" is not a recognized tier (1y, 2y, lifetime, none) — memory stays disabled.`);
        }
        const enabled = tier !== 'none' && recognized;
        return { enabled, tier, retentionDays: enabled ? TIERS[tier] : null };
      })(),
    };
  })(),
  // WhatsApp Business Cloud API bridge (src/routes/whatsapp.js) — lets an
  // allowlisted phone number chat with AIDA's master-admin context over
  // WhatsApp instead of the web app. Deliberately NOT validated via
  // required() — same reasoning as `aida` above, the app must keep booting
  // even before this is configured; the route itself no-ops until enabled.
  whatsapp: (() => {
    const accessToken = process.env.WHATSAPP_ACCESS_TOKEN || null;
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || null;
    // Optional: map a specific allowed phone number to a specific
    // platform_admins row by email, e.g. {"8310066102":"masteradmin@ogplus.com"}
    // — so the AIDA reply/audit trail (job approve/reject) reflects who
    // actually messaged. A number with no entry here falls back to the
    // first active platform admin at request time (see routes/whatsapp.js).
    let adminMap = {};
    if (process.env.WHATSAPP_ADMIN_MAP) {
      try { adminMap = JSON.parse(process.env.WHATSAPP_ADMIN_MAP); }
      catch (e) { console.error('[config] WHATSAPP_ADMIN_MAP is not valid JSON, ignoring:', e.message); }
    }
    // Tenant-scoped WhatsApp numbers — e.g. {"6360638447":"sitara"} — maps a
    // phone number straight to ONE company slug, completely separate from
    // allowedNumbers (full masteradmin access, every tenant, every tool) and
    // ai_contacts (tool-free small talk, no data access at all). A message
    // from one of these numbers gets AIDA's real tools for that ONE company,
    // narrowed further in routes/whatsapp.js to just that company's own
    // read-only query tools (e.g. Sitara Drapes' sitara_* tools) — never
    // masteradmin tools, never another tenant's data. Defaults to the one
    // number/tenant pair requested so this works with no env var set; set
    // WHATSAPP_TENANT_NUMBERS explicitly to add more or override it.
    let tenantNumbers = { '6360638447': 'sitara' };
    if (process.env.WHATSAPP_TENANT_NUMBERS) {
      try { tenantNumbers = JSON.parse(process.env.WHATSAPP_TENANT_NUMBERS); }
      catch (e) { console.error('[config] WHATSAPP_TENANT_NUMBERS is not valid JSON, ignoring:', e.message); }
    }
    return {
      enabled: !!(accessToken && phoneNumberId),
      // Arbitrary secret YOU pick and enter into Meta's webhook setup form —
      // proves the GET verification handshake request actually came from
      // your own Meta app config, not a guess.
      verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || null,
      accessToken,
      phoneNumberId,
      // Meta app's "App Secret" — used to verify the X-Hub-Signature-256
      // header on every incoming POST, so a forged request can't impersonate
      // an allowed number. Strongly recommended; POSTs are rejected outright
      // once this is set.
      appSecret: process.env.WHATSAPP_APP_SECRET || null,
      allowedNumbers: (process.env.WHATSAPP_ALLOWED_NUMBERS || '')
        .split(',').map((s) => s.trim()).filter(Boolean),
      adminMap,
      tenantNumbers,
      // Where AIDA sends a bug/feature report's plan-of-action summary for
      // human review (jobKinds/userReportedIssue.js) — the developer/master
      // admin's own number, separate from allowedNumbers (which is about who
      // is allowed to MESSAGE AIDA, not who AIDA proactively notifies).
      masterAdminNumber: process.env.WHATSAPP_MASTERADMIN_NUMBER || null,
    };
  })(),
  // AIDA roadmap item 4a — a WhatsApp ping to every allowed number once a
  // prod deploy finishes. Called by the GitHub Actions workflow itself
  // (main_og-track-backend.yml), not a logged-in admin — a shared secret
  // header is the right fit here, not a full JWT.
  deployNotify: {
    secret: process.env.DEPLOY_NOTIFY_SECRET || null,
  },
  // Azure Communication Services Email (src/utils/email.js) — currently just
  // the "forgot password" flow (src/routes/users.js). Deliberately NOT
  // validated via required() — same reasoning as `aida`/`whatsapp` above.
  email: {
    enabled: !!(process.env.AZURE_ACS_EMAIL_CONNECTION_STRING && process.env.AZURE_ACS_EMAIL_SENDER),
    connectionString: process.env.AZURE_ACS_EMAIL_CONNECTION_STRING || null,
    // Must be a MailFrom sender already verified on this ACS resource's
    // domain (e.g. "no-reply@ogplus.in") — ACS rejects sends from anything
    // not explicitly added there, see the domain-setup steps in chat.
    senderAddress: process.env.AZURE_ACS_EMAIL_SENDER || null,
    // Base URL of the deployed frontend — the reset-password link emailed to
    // a user is `${frontendBaseUrl}/reset-password?token=...&company=...`.
    // No default: without this, a reset email would go out with a broken
    // link, so treat it as required for the feature to actually work even
    // though it's not required() at boot (same "keep booting either way"
    // reasoning as the rest of this block).
    frontendBaseUrl: process.env.FRONTEND_BASE_URL || null,
    // Sitara's own order-recovery confirmation emails (AIDA roadmap item —
    // BigCommerce/Razorpay order recovery) need a Sitara-branded sender, NOT
    // the platform's generic no-reply address above — a Sitara customer
    // shouldn't get an email that looks like it's from unrelated OG Track
    // infrastructure. Falls back to the main sender if unset, so this never
    // silently fails to send, just looks less branded until configured.
    sitaraOrderSender: process.env.SITARA_ORDER_EMAIL_SENDER || null,
  },
  // Microsoft Graph — AIDA roadmap item 3 (email monitoring). Client-
  // credentials OAuth2 app registration against a real Microsoft 365
  // mailbox, with Mail.Read APPLICATION permission (admin-consented) scoped
  // to that mailbox via an Exchange application access policy — the mailbox
  // itself is NOT owned by whoever the credentials belong to, it's a
  // dedicated shared mailbox this app is granted read access to. See
  // src/aida/emailMonitor.js. Deliberately NOT validated via required() —
  // same "keep booting either way" reasoning as every other integration here.
  microsoftGraph: (() => {
    const tenantId = process.env.MS_GRAPH_TENANT_ID || null;
    const clientId = process.env.MS_GRAPH_CLIENT_ID || null;
    const clientSecret = process.env.MS_GRAPH_CLIENT_SECRET || null;
    // Which "To" address triggers a watch, mapped to which WhatsApp number
    // gets the summary — e.g. {"shubham@ogplus.in":"918310066102",
    // "sp@sanj.co":"919845009748"}. The watched mailbox itself
    // (config.microsoftGraph.mailbox) only needs to be CC'd for AIDA to see
    // the mail at all — it's the "To" address that decides who gets notified.
    let recipientRouting = {};
    if (process.env.MS_GRAPH_RECIPIENT_ROUTING) {
      try { recipientRouting = JSON.parse(process.env.MS_GRAPH_RECIPIENT_ROUTING); }
      catch (e) { console.error('[config] MS_GRAPH_RECIPIENT_ROUTING is not valid JSON, ignoring:', e.message); }
    }
    return {
      enabled: !!(tenantId && clientId && clientSecret),
      tenantId, clientId, clientSecret,
      mailbox: process.env.MS_GRAPH_MAILBOX || 'aida@sanj.co',
      recipientRouting,
      pollIntervalMs: parseInt(process.env.MS_GRAPH_POLL_INTERVAL_MS || '', 10) || 4 * 60 * 1000,
    };
  })(),
  // AIDA roadmap item 18 — masteradmin "Sign in with Microsoft" (an
  // additional, optional login path — NOT a replacement for the existing
  // password login; see masteradmin.js's /sso/login, /sso/callback,
  // /sso/exchange). Reuses the same Entra tenant as config.microsoftGraph by
  // default (same M365 org), but takes its OWN clientId/clientSecret/
  // redirectUri — sign-in needs a DELEGATED `openid profile email` scope,
  // a different permission TYPE from microsoftGraph's APPLICATION-only
  // Mail.Read, so this is deliberately a separate (or separately-configured)
  // app registration, never assumed to share microsoftGraph's client
  // credentials. redirectUri/frontendCallbackUrl are full URIs you set
  // directly (same "no derived guessing" convention as ZOHO_REDIRECT_URI),
  // not built from a base URL. Deliberately NOT validated via required() —
  // same "keep booting either way" reasoning as every other integration here.
  microsoftSso: (() => {
    const tenantId = process.env.MS_SSO_TENANT_ID || process.env.MS_GRAPH_TENANT_ID || null;
    const clientId = process.env.MS_SSO_CLIENT_ID || null;
    const clientSecret = process.env.MS_SSO_CLIENT_SECRET || null;
    const redirectUri = process.env.MS_SSO_REDIRECT_URI || null; // this backend's own callback, e.g. https://og-track-backend.azurewebsites.net/api/masteradmin/sso/callback
    const frontendCallbackUrl = process.env.MS_SSO_FRONTEND_CALLBACK_URL || null; // where the browser lands after a successful/failed sign-in, e.g. https://aida.sanj.co/masteradmin-sso-callback.html
    return {
      enabled: !!(tenantId && clientId && clientSecret && isHttpUrl(redirectUri) && isHttpUrl(frontendCallbackUrl)),
      tenantId, clientId, clientSecret, redirectUri, frontendCallbackUrl,
    };
  })(),
  // AIDA roadmap item 18 Phase 2 — tenant-user "Sign in with Microsoft",
  // available to every company by default, no per-company setup. A
  // DELIBERATELY SEPARATE Entra app registration from `microsoftSso` above —
  // that one is locked to a single org (your own M365 tenant, for
  // masteradmin only); this one must be registered as "Accounts in any
  // organizational directory and personal Microsoft accounts" (authority
  // `common`) so literally any tenant user's own Microsoft identity — their
  // employer's M365 tenant, or just a personal outlook.com account — can
  // sign in, since most OG Track customer companies won't have their own
  // M365 tenant at all. ONE shared client/secret/redirect URI across every
  // company (Entra needs one fixed, pre-registered redirect URI — a tenant
  // user's company slug is threaded through the OAuth `state` parameter
  // instead, signed with the app's own JWT secret so it can't be tampered
  // with in transit — see routes/users.js's sso/login + the global
  // tenantSsoCallbackRouter). SSO only ever LINKS an existing active user row
  // by email on first use — it never creates a new user account, exactly
  // like masteradmin's own SSO (no equivalent of "sign up via Microsoft").
  // clientId/clientSecret default to the SAME app registration as
  // microsoftSso above — a single Entra app CAN serve both flows as long as
  // it's registered with the broadest "Accounts in any organizational
  // directory and personal Microsoft accounts" option (Microsoft allows
  // restricting to a MORE specific authority than an app's own registration
  // at request time, e.g. masteradmin's flow using its own tenant-specific
  // authority, but never a broader one) — so set MS_SSO_CLIENT_ID/SECRET
  // once and add a second redirect URI to that same app instead of
  // registering a brand new one, unless you'd rather keep them fully
  // separate (then just set TENANT_SSO_CLIENT_ID/SECRET explicitly too).
  tenantSso: (() => {
    const clientId = process.env.TENANT_SSO_CLIENT_ID || process.env.MS_SSO_CLIENT_ID || null;
    const clientSecret = process.env.TENANT_SSO_CLIENT_SECRET || process.env.MS_SSO_CLIENT_SECRET || null;
    const redirectUri = process.env.TENANT_SSO_REDIRECT_URI || null; // this backend's own fixed callback, e.g. https://<backend>/api/tenant-sso/callback — MUST differ from MS_SSO_REDIRECT_URI even when the app is shared
    const frontendCallbackUrl = process.env.TENANT_SSO_FRONTEND_CALLBACK_URL || null; // where the browser lands after sign-in, e.g. https://aida.sanj.co/sso-callback.html
    return {
      enabled: !!(clientId && clientSecret && isHttpUrl(redirectUri) && isHttpUrl(frontendCallbackUrl)),
      clientId, clientSecret, redirectUri, frontendCallbackUrl,
    };
  })(),
  // Zoho Books (AIDA roadmap item 5) — per-company OAuth2, NOT a global
  // API key like every integration above. clientId/clientSecret here are
  // the ONE Zoho API console app's credentials (shared across every
  // company's connection); each company's own access/refresh tokens live
  // in OGCore's zoho_connections table instead, since multiple OG Track
  // companies can point at the SAME Zoho organization (e.g. Sitara Drapes
  // books through OG Plus's own org, distinguished by a Zoho "Branch").
  zoho: (() => {
    const clientId = process.env.ZOHO_CLIENT_ID || null;
    const clientSecret = process.env.ZOHO_CLIENT_SECRET || null;
    return {
      enabled: !!(clientId && clientSecret),
      clientId, clientSecret,
      // Zoho has region-specific accounts/API hosts (.com/.eu/.in/.com.au/...)
      // — India-registered Zoho accounts (the real case here) use .in, not
      // the US .com default most of Zoho's generic docs show.
      accountsBaseUrl: process.env.ZOHO_ACCOUNTS_BASE_URL || 'https://accounts.zoho.in',
      apiBaseUrl: process.env.ZOHO_API_BASE_URL || 'https://www.zohoapis.in',
      redirectUri: process.env.ZOHO_REDIRECT_URI || null,
    };
  })(),
  // AIDA per-user OAuth connectors (src/aida/connectors/) — "connect MY
  // Google Drive/GitHub/Notion/Slack to AIDA", phase 1 (connect/disconnect/
  // status only, no file browsing yet). Each provider needs its own OAuth
  // app registered by the user; the backend's own callback route
  // (/api/aida/connectors/:provider/callback, mounted directly in server.js,
  // NOT under /api/:slug or /api/masteradmin — one fixed URL per provider
  // regardless of which tenant/masteradmin initiated the connect, matching
  // Zoho Books' own "one backend callback, not the frontend" convention)
  // needs this exact backendBaseUrl + path registered in each provider's own
  // OAuth app console as its redirect URI.
  aidaConnectors: (() => {
    const backendBaseUrl = process.env.AIDA_CONNECTORS_BASE_URL || null;
    const redirectUriFor = (provider) => (backendBaseUrl ? `${backendBaseUrl}/api/aida/connectors/${provider}/callback` : null);
    const provider = (envPrefix, name) => {
      const clientId = process.env[`${envPrefix}_CLIENT_ID`] || null;
      const clientSecret = process.env[`${envPrefix}_CLIENT_SECRET`] || null;
      return { enabled: !!(clientId && clientSecret && backendBaseUrl), clientId, clientSecret, redirectUri: redirectUriFor(name) };
    };
    return {
      backendBaseUrl,
      google_drive: provider('GOOGLE_DRIVE_OAUTH', 'google_drive'),
      github: provider('GITHUB_OAUTH', 'github'),
      notion: provider('NOTION_OAUTH', 'notion'),
      slack: provider('SLACK_OAUTH', 'slack'),
    };
  })(),
  // Twilio (src/aida/twilio.js) — urgent-email voice-call escalation only
  // (AIDA roadmap item 3). Not used for anything else in this phase.
  twilio: (() => {
    const accountSid = process.env.TWILIO_ACCOUNT_SID || null;
    const authToken = process.env.TWILIO_AUTH_TOKEN || null;
    const fromNumber = process.env.TWILIO_FROM_NUMBER || null;
    return {
      enabled: !!(accountSid && authToken && fromNumber),
      accountSid, authToken, fromNumber,
    };
  })(),
  // AIDA roadmap item 6 — Azure Cost Management dashboard (masteradmin-only).
  // A SEPARATE Azure AD app registration ("og-track-cost-reader") from the
  // app's own identity, scoped via IAM to ONLY "Cost Management Reader" on
  // the subscription — read-only spend data, nothing else. Same soft-
  // optional idiom as every other integration here.
  azureCost: (() => {
    const tenantId = process.env.AZURE_COST_TENANT_ID || null;
    const clientId = process.env.AZURE_COST_CLIENT_ID || null;
    const clientSecret = process.env.AZURE_COST_CLIENT_SECRET || null;
    const subscriptionId = process.env.AZURE_COST_SUBSCRIPTION_ID || null;
    return {
      enabled: !!(tenantId && clientId && clientSecret && subscriptionId),
      tenantId, clientId, clientSecret, subscriptionId,
    };
  })(),
  // BigCommerce (src/routes/sitara.js's webhook + outbound status push) —
  // Sitara Bespoke's own store, global env vars per the user's own choice
  // (only one company uses this today). Deliberately NOT validated via
  // required() — same reasoning as the rest of this file.
  bigcommerce: {
    enabled: !!(process.env.BIGCOMMERCE_STORE_HASH && process.env.BIGCOMMERCE_ACCESS_TOKEN),
    storeHash: process.env.BIGCOMMERCE_STORE_HASH || null,
    accessToken: process.env.BIGCOMMERCE_ACCESS_TOKEN || null,
    // BigCommerce doesn't sign webhook payloads with a computed HMAC the way
    // Meta/Stripe do — its real mechanism is a custom header you attach when
    // creating the webhook subscription (BigCommerce V3 Webhooks API's
    // "headers" field). This is that header's expected value; the header
    // NAME itself is hardcoded to X-Sitara-Webhook-Secret in sitara.js — use
    // that exact name when creating the webhook subscription.
    webhookSecret: process.env.BIGCOMMERCE_WEBHOOK_SECRET || null,
  },
  // Shopify (src/routes/sitara.js) — second order source alongside
  // BigCommerce, same company (Sitara Bespoke previously ran on Shopify
  // before migrating to BigCommerce). Global env vars, same reasoning as
  // bigcommerce above — deliberately NOT validated via required().
  // Shopify signs webhooks with a computed HMAC-SHA256 of the raw body
  // (X-Shopify-Hmac-Sha256 header) — unlike BigCommerce's static shared
  // header, this one needs the secret from the Shopify app's own
  // "Webhooks" config, not an arbitrary value you choose yourself.
  shopify: {
    enabled: !!(process.env.SHOPIFY_SHOP_DOMAIN && process.env.SHOPIFY_ADMIN_API_TOKEN),
    shopDomain: process.env.SHOPIFY_SHOP_DOMAIN || null, // e.g. "sitara-drapes.myshopify.com"
    adminApiToken: process.env.SHOPIFY_ADMIN_API_TOKEN || null,
    apiVersion: process.env.SHOPIFY_API_VERSION || '2025-01',
    // The app's Client ID/Client secret (from the Dev Dashboard's "API
    // credentials" section) — this is the SAME secret Shopify uses to sign
    // webhooks (clientSecret and webhookSecret are the same value, so only
    // one env var is needed for both purposes).
    clientId: process.env.SHOPIFY_CLIENT_ID || null,
    webhookSecret: process.env.SHOPIFY_WEBHOOK_SECRET || null,
  },
  // Razorpay (src/routes/sitara.js's payment reconciliation) — Sitara's
  // existing payment gateway behind BigCommerce checkout. Global env vars,
  // same reasoning as bigcommerce above.
  razorpay: {
    enabled: !!(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
    keyId: process.env.RAZORPAY_KEY_ID || null,
    keySecret: process.env.RAZORPAY_KEY_SECRET || null,
    // Razorpay DOES sign webhooks with a computed HMAC-SHA256 of the raw
    // body (unlike BigCommerce) — this is that secret, set when creating
    // the webhook in Razorpay's own dashboard (Settings > Webhooks).
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || null,
    // Live-confirmed 2026-10-08: Razorpay's webhook delivery to this server
    // isn't 100% reliable — 4 real captured payments for Sitara never
    // arrived at all for 10-26 days, and one never got its "captured"
    // follow-up after an initial "authorized" webhook. src/sitaraRazorpayScheduler.js
    // re-syncs directly against Razorpay's own API (the actual source of
    // truth) on this interval so a missed webhook doesn't silently stay
    // missed.
    //
    // Live-confirmed 2026-12-02: a daily interval also left a genuine race
    // condition uncorrected for up to 24h — a payment's webhook can reach us
    // and get synced a few seconds BEFORE the matching Shopify order's own
    // webhook has created its sitara_orders row (confirmed on a real payment:
    // synced at 12:06:00, the matching order wasn't created until 12:06:04).
    // syncRazorpayPayment's own 65s retry window doesn't always cover this,
    // so the payment is left unmatched until the next scheduled re-sync —
    // which a 24h interval meant could be a full day. Now that the scheduler
    // is bounded to a trailing window (not all-time) it's cheap enough to run
    // far more often, so a race-condition miss self-heals within minutes
    // instead of up to a day.
    backfillIntervalMs: parseInt(process.env.RAZORPAY_BACKFILL_INTERVAL_MS || '', 10) || 10 * 60 * 1000,
  },
  // Weekly Sitara Razorpay-vs-orders reconciliation email (src/
  // sitaraWeeklyReconciliation.js) — same "pull straight from Razorpay, match
  // against sitara_orders, surface captured-but-missing orders" done manually
  // 2026-10-19, now on a recurring weekly schedule. Recipients are real,
  // explicitly requested addresses, kept overridable via env var rather than
  // hardcoded so they can change without a code edit.
  sitaraWeeklyReconciliation: {
    recipientTo: process.env.SITARA_WEEKLY_REPORT_TO || 'thomas@ogplus.in',
    recipientCc: (process.env.SITARA_WEEKLY_REPORT_CC || 'pushpa@ogplus.in')
      .split(',').map((s) => s.trim()).filter(Boolean),
    // Checked hourly; actually runs once 7 days have passed since the last
    // run (persisted in OGCore's ai_sitara_weekly_reconciliation_state) —
    // same "poll often, act rarely" shape as emailMonitor.js's own interval.
    checkIntervalMs: parseInt(process.env.SITARA_WEEKLY_REPORT_CHECK_INTERVAL_MS || '', 10) || 60 * 60 * 1000,
    periodMs: parseInt(process.env.SITARA_WEEKLY_REPORT_PERIOD_MS || '', 10) || 7 * 24 * 60 * 60 * 1000,
  },
  // Monthly Sitara Razorpay-vs-BigCommerce sales reconciliation email (src/
  // sitaraMonthlyReconciliation.js) — a single chronological list of every
  // captured Razorpay payment for the previous calendar month (matched or
  // not), explicitly requested 2026-11-02 in the same format as a report
  // generated by hand earlier. Reuses the weekly report's already-approved
  // recipients by default (same ops audience) — override independently via
  // env var if the monthly audience should differ.
  sitaraMonthlyReconciliation: {
    recipientTo: process.env.SITARA_MONTHLY_REPORT_TO || process.env.SITARA_WEEKLY_REPORT_TO || 'thomas@ogplus.in',
    recipientCc: (process.env.SITARA_MONTHLY_REPORT_CC || process.env.SITARA_WEEKLY_REPORT_CC || 'pushpa@ogplus.in')
      .split(',').map((s) => s.trim()).filter(Boolean),
    // Checked hourly; actually sends once a new calendar month has started
    // AND the previous month hasn't already been sent (persisted in OGCore's
    // ai_sitara_monthly_reconciliation_state) — same "poll often, act rarely"
    // shape as the weekly report's own interval.
    checkIntervalMs: parseInt(process.env.SITARA_MONTHLY_REPORT_CHECK_INTERVAL_MS || '', 10) || 60 * 60 * 1000,
  },
  // Sitara order-staleness threshold — computed at read time (src/routes/
  // sitara.js), not a background poller, so there's no extra always-on job
  // keeping OGCore/the tenant DB active (see the Azure cost investigation,
  // 2026-09-10, for why that matters).
  sitara: {
    staleOrderDays: Number(process.env.SITARA_STALE_ORDER_DAYS || 3),
  },
  // Daily birthday-announcement email (src/birthdayEmailNotifier.js) — for
  // every active company, whenever a user's dbo.users.date_of_birth matches
  // today, every active user in that SAME company (not cross-tenant) gets an
  // email announcing it. The real once-a-year guard is each matched user's
  // own last_birthday_email_year column (patch_23), not this interval.
  // Unlike the Sitara weekly/monthly reconciliation pollers, checkAndRun()
  // here queries every active tenant's OWN database directly on every tick
  // (no cheap OGCore-only "is it due" gate first) — so this interval, not
  // just those, is a direct hit against every tenant DB. Found 2026-11-20:
  // left at the old hourly default, this query — landing almost exactly on
  // each serverless tenant DB's 60-minute auto-pause window — was enough to
  // keep every tenant database "Online" around the clock instead of pausing
  // between real use (same class of bug already fixed for OGCore itself,
  // see jobRunner.js's POLL_INTERVAL_MS comment). A birthday only needs
  // checking once a day, so once a day is what this now does.
  birthdayEmail: {
    checkIntervalMs: parseInt(process.env.BIRTHDAY_EMAIL_CHECK_INTERVAL_MS || '', 10) || 24 * 60 * 60 * 1000,
  },
  // OG Plus drug-lookup API (src/routes/drugs.js) — a public, read-only
  // endpoint backing a Chrome extension: scans a page the person is viewing
  // for a drug name, calls this to check whether OG Plus has a patient
  // assistance plan for it. Gated by a shared API key (not a login — the
  // caller is an anonymous browser extension, not a signed-in user), same
  // shared-secret convention as deployNotify above. Deliberately fail-closed
  // (503) if unset, unlike the webhook secrets elsewhere in this file that
  // fail open in dev — this endpoint is reachable from the public internet
  // from day one, so there's no safe "unconfigured" default.
  ogplusDrugsApi: {
    apiKey: process.env.OGPLUS_DRUGS_API_KEY || null,
    // Base URL for building each drug's public page link in GET /list's
    // `url` field (e.g. "https://drugassist.us" + "/medications/" + row's
    // slug). Not hardcoded since this is OG Plus's own public marketing
    // site, not something this backend owns — confirm/override via env var
    // if it ever changes. The "/medications/" segment is appended in code
    // (src/routes/drugs.js), not stored here, since that's superapp-backend
    // route structure, not part of the site's base origin.
    publicSiteBaseUrl: process.env.OGPLUS_DRUGS_PUBLIC_SITE_BASE_URL || 'https://drugassist.us',
    // Shared secret for the server-to-server GET /ads/resolve call made by
    // superapp-backend (not browser-facing, so no need for a per-partner
    // key scheme here — just one shared secret between the two backends).
    adsInternalKey: process.env.OGPLUS_ADS_INTERNAL_KEY || null,
    // This server's OWN public base URL — where drugassist-widget.js itself
    // is served from (public/widget/, mounted at /widget in server.js), NOT
    // publicSiteBaseUrl above (that's superapp-backend's domain, where the
    // *pages* the widget links to live). Partner sites embed a <script src>
    // pointing here. Defaults to this backend's known Azure App Service host
    // in production; override for local dev (e.g. http://localhost:3001).
    widgetBaseUrl: process.env.OGTRACK_PUBLIC_BASE_URL
      || 'https://og-track-backend-c9ergsc8fchygmez.centralindia-01.azurewebsites.net',
  },
};
import type { EgressClass, ProviderApi } from "@capsa/shared-types";

/**
 * Built-in provider presets for common model vendors (spec §9.2).
 *
 * A preset is only a convenience default: users stay authoritative and can
 * override `baseUrl`, `api`, `apiKeyEnv` or the egress class per provider in
 * `~/.config/capsa/models.yaml`. Credentials are never stored here - only the
 * env var name that may hold the key.
 */
export interface ProviderPreset {
  id: string;
  label: string;
  api: ProviderApi;
  baseUrl: string;
  apiKeyEnv: string;
  egressClass: EgressClass;
  region: "cn" | "global" | "local";
}

/** Chinese vendors (OpenAI-compatible unless noted). */
const CN_PRESETS: readonly ProviderPreset[] = [
  { id: "deepseek", label: "DeepSeek", api: "openai", baseUrl: "https://api.deepseek.com/v1", apiKeyEnv: "DEEPSEEK_API_KEY", egressClass: "public_cloud", region: "cn" },
  { id: "qwen", label: "Qwen (DashScope)", api: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", apiKeyEnv: "DASHSCOPE_API_KEY", egressClass: "public_cloud", region: "cn" },
  { id: "moonshot", label: "Moonshot (Kimi)", api: "openai", baseUrl: "https://api.moonshot.cn/v1", apiKeyEnv: "MOONSHOT_API_KEY", egressClass: "public_cloud", region: "cn" },
  { id: "zhipu", label: "Zhipu (GLM)", api: "openai", baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKeyEnv: "ZHIPU_API_KEY", egressClass: "public_cloud", region: "cn" },
  { id: "minimax", label: "MiniMax", api: "openai", baseUrl: "https://api.minimax.chat/v1", apiKeyEnv: "MINIMAX_API_KEY", egressClass: "public_cloud", region: "cn" },
  { id: "baichuan", label: "Baichuan", api: "openai", baseUrl: "https://api.baichuan-ai.com/v1", apiKeyEnv: "BAICHUAN_API_KEY", egressClass: "public_cloud", region: "cn" },
  { id: "stepfun", label: "StepFun", api: "openai", baseUrl: "https://api.stepfun.com/v1", apiKeyEnv: "STEPFUN_API_KEY", egressClass: "public_cloud", region: "cn" },
  { id: "hunyuan", label: "Tencent Hunyuan", api: "openai", baseUrl: "https://api.hunyuan.cloud.tencent.com/v1", apiKeyEnv: "HUNYUAN_API_KEY", egressClass: "public_cloud", region: "cn" },
  { id: "doubao", label: "Doubao (Volcengine Ark)", api: "openai", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", apiKeyEnv: "ARK_API_KEY", egressClass: "public_cloud", region: "cn" },
  { id: "siliconflow", label: "SiliconFlow", api: "openai", baseUrl: "https://api.siliconflow.cn/v1", apiKeyEnv: "SILICONFLOW_API_KEY", egressClass: "public_cloud", region: "cn" },
  { id: "yi", label: "Yi (01.AI)", api: "openai", baseUrl: "https://api.lingyiwanwu.com/v1", apiKeyEnv: "YI_API_KEY", egressClass: "public_cloud", region: "cn" },
];

/** International vendors. */
const GLOBAL_PRESETS: readonly ProviderPreset[] = [
  { id: "openai", label: "OpenAI", api: "openai", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", egressClass: "public_cloud", region: "global" },
  { id: "anthropic", label: "Anthropic Claude", api: "anthropic", baseUrl: "https://api.anthropic.com", apiKeyEnv: "ANTHROPIC_API_KEY", egressClass: "public_cloud", region: "global" },
  { id: "gemini", label: "Google Gemini", api: "openai", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", apiKeyEnv: "GEMINI_API_KEY", egressClass: "public_cloud", region: "global" },
  { id: "mistral", label: "Mistral AI", api: "openai", baseUrl: "https://api.mistral.ai/v1", apiKeyEnv: "MISTRAL_API_KEY", egressClass: "public_cloud", region: "global" },
  { id: "xai", label: "xAI (Grok)", api: "openai", baseUrl: "https://api.x.ai/v1", apiKeyEnv: "XAI_API_KEY", egressClass: "public_cloud", region: "global" },
  { id: "groq", label: "Groq", api: "openai", baseUrl: "https://api.groq.com/openai/v1", apiKeyEnv: "GROQ_API_KEY", egressClass: "public_cloud", region: "global" },
  { id: "openrouter", label: "OpenRouter", api: "openai", baseUrl: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENROUTER_API_KEY", egressClass: "public_cloud", region: "global" },
  { id: "together", label: "Together AI", api: "openai", baseUrl: "https://api.together.xyz/v1", apiKeyEnv: "TOGETHER_API_KEY", egressClass: "public_cloud", region: "global" },
  { id: "fireworks", label: "Fireworks AI", api: "openai", baseUrl: "https://api.fireworks.ai/inference/v1", apiKeyEnv: "FIREWORKS_API_KEY", egressClass: "public_cloud", region: "global" },
  { id: "perplexity", label: "Perplexity", api: "openai", baseUrl: "https://api.perplexity.ai", apiKeyEnv: "PERPLEXITY_API_KEY", egressClass: "public_cloud", region: "global" },
  // OpenCode Zen gateway: also covers opencode subscription/plan keys ("Go").
  { id: "opencode", label: "OpenCode Zen", api: "openai", baseUrl: "https://opencode.ai/zen/v1", apiKeyEnv: "OPENCODE_API_KEY", egressClass: "public_cloud", region: "global" },
];

/** Local inference servers: no key, never leave the machine. */
const LOCAL_PRESETS: readonly ProviderPreset[] = [
  { id: "ollama", label: "Ollama (local)", api: "ollama", baseUrl: "http://127.0.0.1:11434/v1", apiKeyEnv: "OLLAMA_API_KEY", egressClass: "local", region: "local" },
  { id: "lmstudio", label: "LM Studio (local)", api: "openai", baseUrl: "http://127.0.0.1:1234/v1", apiKeyEnv: "LMSTUDIO_API_KEY", egressClass: "local", region: "local" },
  { id: "vllm", label: "vLLM (local)", api: "openai", baseUrl: "http://127.0.0.1:8000/v1", apiKeyEnv: "VLLM_API_KEY", egressClass: "local", region: "local" },
];

/**
 * All built-in presets. Defaults only: `models.yaml` wins for base URL, api,
 * key env and egress class, so users can point a preset anywhere.
 */
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [...CN_PRESETS, ...GLOBAL_PRESETS, ...LOCAL_PRESETS];

const PRESETS_BY_ID: ReadonlyMap<string, ProviderPreset> = new Map(PROVIDER_PRESETS.map((p) => [p.id, p]));

/** Look up a preset by provider id (case-insensitive). */
export function findProviderPreset(id: string): ProviderPreset | undefined {
  const key = id.trim().toLowerCase();
  return PRESETS_BY_ID.get(key);
}


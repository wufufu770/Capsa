import type { CliRuntime } from "../runtime.ts";
import { PROVIDER_PRESETS } from "@capsa/interactive";

/**
 * Provider credentials for the interactive workbench.
 *
 * Secrets only travel into `SecretBroker`; every view returned here contains
 * names and boolean status, never the credential itself, so callers can render
 * them into a transcript without redaction gaps.
 */
export interface ProviderCredentialStatus {
  provider: string;
  hasStoredCredential: boolean;
  hasEnvCredential: boolean;
  apiKeyEnv?: string;
  baseUrl?: string;
  api?: string;
}

export class ConnectionService {
  constructor(private readonly runtime: CliRuntime) {}

  async providerStatus(): Promise<ProviderCredentialStatus[]> {
    const ids = new Set<string>([
      ...this.runtime.modelRegistry.models.map((m) => m.provider),
      ...(this.runtime.modelRegistry.providers ?? []).map((p) => p.id),
      ...PROVIDER_PRESETS.map((p) => p.id),
      ...(await this.runtime.secretBroker.listSecrets().catch(() => [])),
    ]);
    const out: ProviderCredentialStatus[] = [];
    for (const provider of [...ids].sort()) {
      const model = this.runtime.modelRegistry.models.find((m) => m.provider === provider);
      const stored = await this.runtime.secretBroker.getSecret(provider).catch(() => null);
      const envName = model?.apiKeyEnv ?? this.runtime.modelRegistry.providers?.find((p) => p.id === provider)?.apiKeyEnv;
      const envValue = envName ? process.env[envName] : undefined;
      out.push({
        provider,
        hasStoredCredential: Boolean(stored),
        hasEnvCredential: Boolean(envValue && envValue.trim().length > 0),
        ...(envName ? { apiKeyEnv: envName } : {}),
        ...(model?.baseUrl ? { baseUrl: model.baseUrl } : {}),
        ...(model?.api ? { api: model.api } : {}),
      });
    }
    return out;
  }

  /** Store a provider key; an empty value deletes the stored credential instead. */
  async setProviderKey(provider: string, key: string): Promise<"stored" | "deleted"> {
    const id = provider.trim();
    if (!id) throw new Error("provider id is required");
    if (key.trim().length === 0) {
      const deleted = await this.runtime.secretBroker.deleteSecret(id);
      return deleted ? "deleted" : "stored";
    }
    await this.runtime.secretBroker.setSecret(id, key.trim());
    return "stored";
  }

  /** Register a model for a provider without touching the TUI state. */
  async addModel(input: { id: string; provider: string; api?: string; baseUrl?: string; apiKeyEnv?: string; egressClass?: "local" | "private_enterprise" | "public_cloud"; contextLimit?: number }): Promise<void> {
    const { loadModelRegistry, saveModelRegistry } = await import("@capsa/interactive");
    const { join } = await import("node:path");
    const loaded = loadModelRegistry(this.runtime.paths.home);
    const id = input.id.trim();
    const provider = input.provider.trim();
    if (!id || !provider) throw new Error("model id and provider are required");
    const contextLimit = input.contextLimit && input.contextLimit > 0 ? input.contextLimit : 128_000;
    const entry = {
      id,
      provider,
      egressClass: input.egressClass ?? ("local" as const),
      contextLimit,
      qualityWindow: Math.min(contextLimit, 128_000),
      supportsReasoning: false,
      supportsPromptCache: "automatic" as const,
      pricingPer1mUsd: { input: 0, cachedInput: 0, output: 0 },
      ...(input.api ? { api: input.api as "openai" | "anthropic" | "mock" | "ollama" } : {}),
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      ...(input.apiKeyEnv ? { apiKeyEnv: input.apiKeyEnv } : {}),
    };
    saveModelRegistry(join(this.runtime.paths.home, "models.yaml"), {
      ...loaded.registry,
      models: [...loaded.registry.models.filter((m) => m.id !== id), entry],
    });
  }

  async removeModel(modelId: string): Promise<boolean> {
    const { loadModelRegistry, saveModelRegistry } = await import("@capsa/interactive");
    const { join } = await import("node:path");
    const loaded = loadModelRegistry(this.runtime.paths.home);
    const exists = loaded.registry.models.some((m) => m.id === modelId);
    if (!exists) return false;
    const models = loaded.registry.models.filter((m) => m.id !== modelId);
    const routing = { ...loaded.registry.routing };
    for (const role of Object.keys(routing) as (keyof typeof routing)[]) {
      if (routing[role] === modelId) routing[role] = models[0]?.id ?? routing[role];
    }
    saveModelRegistry(join(this.runtime.paths.home, "models.yaml"), { ...loaded.registry, models, routing });
    return true;
  }

  async setDefaultModel(modelId: string): Promise<void> {
    const { loadModelRegistry, saveModelRegistry } = await import("@capsa/interactive");
    const { join } = await import("node:path");
    const loaded = loadModelRegistry(this.runtime.paths.home);
    if (!loaded.registry.models.some((m) => m.id === modelId)) throw new Error(`unknown model '${modelId}'`);
    saveModelRegistry(join(this.runtime.paths.home, "models.yaml"), {
      ...loaded.registry,
      routing: { ...loaded.registry.routing, main: modelId },
    });
  }
}

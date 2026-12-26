import type { ModelCompleteRequest, ModelGateway, ModelResponse, ProviderStreamChunk } from "@capsa/shared-types";
import { usageTokens, type TaskBudgetLedger } from "@capsa/fork-join";

/**
 * Wrap a ModelGateway so every completed model call (Main, Branch, Stage B,
 * compaction; streaming or not) records its provider usage into the Task
 * Budget Ledger. Units: tokens (input + output).
 */
export function meterGatewayForTaskBudget(inner: ModelGateway, ledger: TaskBudgetLedger): ModelGateway {
  const wrapped: ModelGateway = {
    async complete(req: ModelCompleteRequest): Promise<ModelResponse> {
      const res = await inner.complete(req);
      ledger.recordUsage(req.taskId, req.agentId, req.role, usageTokens(res.usage));
      return res;
    },
  };
  if (inner.stream) {
    const stream = inner.stream.bind(inner);
    wrapped.stream = async function* (req: ModelCompleteRequest): AsyncIterable<ProviderStreamChunk> {
      const usage = { inputTokens: 0, outputTokens: 0 };
      try {
        for await (const chunk of stream(req)) {
          if (chunk.usage) {
            if (chunk.usage.inputTokens !== undefined) usage.inputTokens = chunk.usage.inputTokens;
            if (chunk.usage.outputTokens !== undefined) usage.outputTokens = chunk.usage.outputTokens;
          }
          yield chunk;
        }
      } finally {
        ledger.recordUsage(req.taskId, req.agentId, req.role, usageTokens(usage));
      }
    };
  }
  return wrapped;
}

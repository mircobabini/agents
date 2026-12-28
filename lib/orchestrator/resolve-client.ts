/**
 * Shared client-side decision resolution helper used by both DecisionsPanel and
 * Mode B Live Voice so both follow identical CAS + plain-chat clientDelivery
 * confirm/abort semantics.
 */

import type { OrchestratorDecision } from "./store";

export type ResolveDecisionVia = "card" | "swipe" | "voice";

export type ResolveDecisionClientOptions = {
  decisionId: string;
  chosenIndex?: number;
  via: ResolveDecisionVia;
  handoff?: boolean;
  /** Plain Chat delivery callback (when thread has no live harness session). */
  onSendChatMessage?: (text: string) => void | Promise<void>;
  fetchImpl?: typeof fetch;
};

export type ResolveDecisionClientResult =
  | {
      ok: true;
      decision?: OrchestratorDecision;
      detached: boolean;
      delivered: boolean;
      pendingClientDelivery: boolean;
    }
  | {
      ok: false;
      status: number;
      code?: string;
      alreadyResolved?: boolean;
      error: string;
    };

/**
 * Resolve an orchestrator decision through POST /api/orchestrator/decisions/:id/resolve,
 * handling plain-chat `clientDelivery` (`confirm_delivery` / `abort_delivery`) atomically.
 */
export async function resolveDecisionClient(
  opts: ResolveDecisionClientOptions,
): Promise<ResolveDecisionClientResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  const payload = opts.handoff
    ? {
        outcome: "handoff",
        via: opts.via,
        clientDelivery: Boolean(opts.onSendChatMessage),
      }
    : {
        chosenIndex: opts.chosenIndex,
        via: opts.via,
        clientDelivery: Boolean(opts.onSendChatMessage),
      };

  const res = await doFetch(`/api/orchestrator/decisions/${encodeURIComponent(opts.decisionId)}/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const data = (await res.json().catch(() => ({}))) as {
    decision?: OrchestratorDecision;
    detached?: boolean;
    delivered?: boolean;
    pendingClientDelivery?: boolean;
    deliveryMessage?: string | null;
    alreadyResolved?: boolean;
    error?: string;
  };

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      code: data.error,
      alreadyResolved: Boolean(data.alreadyResolved),
      error: data.error || `Could not resolve decision (HTTP ${res.status}).`,
    };
  }

  // Plain Chat threads: hold in `resolving` until sendMessage succeeds, then finalize or abort.
  if (data.pendingClientDelivery && data.deliveryMessage && opts.onSendChatMessage) {
    try {
      await opts.onSendChatMessage(data.deliveryMessage);
      await doFetch(`/api/orchestrator/decisions/${encodeURIComponent(opts.decisionId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "confirm_delivery" }),
      });
    } catch {
      await doFetch(`/api/orchestrator/decisions/${encodeURIComponent(opts.decisionId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "abort_delivery" }),
      }).catch(() => {});
      return {
        ok: false,
        status: 502,
        code: "client_delivery_failed",
        error: "Failed to deliver decision choice to chat — kept open.",
      };
    }
  }

  return {
    ok: true,
    decision: data.decision,
    detached: Boolean(data.detached),
    delivered: Boolean(data.delivered || data.pendingClientDelivery),
    pendingClientDelivery: Boolean(data.pendingClientDelivery),
  };
}

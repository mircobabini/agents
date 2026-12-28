import { classifySessionIngress } from './ingress-policy.mjs';
import { buildSessionReply, buildSessionStatus } from './presentation.mjs';
import { ANDROID_WORKSPACE_ID } from './android-thread.mjs';

const FIELDS = ['serverId', 'terminalId', 'nativeSessionId'];
const sameNative = (a, b) => FIELDS.every((key) => typeof a?.[key] === 'string' && a[key] === b?.[key]);
const slackThread = (event) => ({ workspaceId: event.workspaceId, channelId: event.channelId, threadTs: event.threadTs || event.ts });
const messageIdentity = (event) => ({ ...slackThread(event), messageTs: event.ts });

export function bindingToPolicy(binding) {
  if (!binding) return null;
  return {
    ...binding,
    conversation: { ...(binding.slack.workspaceId === ANDROID_WORKSPACE_ID ? { platform: 'android', scope: 'app_thread' } : { platform: 'slack', scope: 'dm_thread' }), workspaceId: binding.slack.workspaceId, channelId: binding.slack.channelId, threadId: binding.slack.threadTs },
    target: binding.native,
  };
}

// Native adapters must recheck live identity at dispatch. Slack IO is pinned
// to the inbound thread and never carries credentials into native adapters.
export class LiveSessionBridge {
  constructor({ store, native, trustedSlackUserIds, meta = null, attachmentIntake = null, outputStore = null, lifecycle = null, artifactPublisher = null }) {
    if (!store || !native || !Array.isArray(trustedSlackUserIds) || !trustedSlackUserIds.length) {
      throw new Error('A binding store, native companion, and trusted Slack identities are required');
    }
    this.store = store;
    this.native = native;
    this.trustedSlackUserIds = trustedSlackUserIds;
    this.meta = meta;
    this.attachmentIntake = attachmentIntake;
    this.outputStore = outputStore;
    this.lifecycle = lifecycle ?? store;
    this.artifactPublisher = artifactPublisher;
  }

  hasBinding(conversation) {
    return Boolean(this.store.getByThread({ slack: { workspaceId: conversation.workspaceId, channelId: conversation.channelId, threadTs: conversation.threadTs ?? conversation.threadId }, activeOnly: false }));
  }

  // Live sessions only; handles never come from historical database rows.
  // Saving the numbered list keeps `session load N` valid for this thread.
  async listSessions({ slack, userId, order = null }) {
    let live = await this.native.listLive();
    if (typeof order === 'function') live = order(live);
    this.store.saveSessionList({ slack, userId, sessions: live });
    return live;
  }

  async routeInbound({ event, identity, io, source = 'direct' }) {
    const binding = this.store.getByThread({ slack: slackThread(event), activeOnly: false });
    const decision = classifySessionIngress({ enabled: true, trustedSlackUserIds: this.trustedSlackUserIds, canonicalAdmin: identity?.canonicalAdmin === true, event, binding: bindingToPolicy(binding) });
    if (decision.disposition === 'normal') return { handled: false };
    if (decision.disposition === 'reject' || (binding && binding.actorUserId !== event.userId)) {
      await this.#notice(io, 'This thread cannot control a terminal session with the current identity or connection.', 'error');
      return { handled: true, disposition: 'rejected' };
    }
    const action = decision.action;
    if (binding && binding.state !== 'active' && !(action.kind === 'session' && ['list', 'load'].includes(action.operation))) {
      await this.#notice(io, 'This synced thread is no longer connected. Run session list and load a session here, or use the newer synced thread. Nothing was forwarded.', 'error');
      return { handled: true, disposition: 'disconnected' };
    }
    if ((event.attachments?.length ?? 0) > 0 && !['message', 'queue'].includes(action.kind)) {
      await this.#notice(io, 'Files were not submitted. Connect the session first, then send the attachments in an ordinary message or with queue.', 'error');
      return { handled: true, disposition: 'attachments_not_submitted' };
    }
    try {
      if (action.kind === 'session' && action.operation === 'list') {
        const live = await this.listSessions({ slack: slackThread(event), userId: event.userId });
        const listing = live.map((session, index) => `${index + 1}. ${session.harness ?? 'Session'} · ${session.summary ?? 'Untitled'} · ${session.handle}`).join('\n');
        await this.#notice(io, listing ? `${listing}\n\nReply here with session load 1 (or another number) to start a synced thread. You can also load by handle.` : 'No eligible live sessions are available.');
        return { handled: true, disposition: 'listed' };
      }
      if (action.kind === 'session' && action.operation === 'load') {
        return await this.#load({ event, action, io, source });
      }
      if (!binding) {
        await this.#notice(io, 'No native session is connected to this thread.', 'error');
        return { handled: true, disposition: 'unbound' };
      }
      const { claimed, claim } = this.store.claimInbound({ slackMessage: messageIdentity(event), bindingId: binding.id, bindingRevision: binding.revision, ingressSurface: source });
      if (!claimed) {
        if (['claimed', 'uncertain'].includes(claim.state)) await this.#notice(io, 'This message already has an unconfirmed delivery. It was not retried; check the terminal before resending.', 'error');
        return { handled: true, disposition: 'duplicate', deliveryState: claim.state };
      }
      const fence = { claimId: claim.id, bindingId: binding.id, bindingRevision: binding.revision };
      try {
        if (action.kind === 'session' && action.operation === 'detach') {
          this.store.markDelivered(fence);
          this.store.detach({ bindingId: binding.id, revision: binding.revision });
          await this.#notice(io, 'Disconnected. The native session and its files are retained.');
          return { handled: true, disposition: 'detached' };
        }
        const current = await this.native.getLive(binding.native);
        if (!current || !sameNative(current.native, binding.native)) throw new Error('Native session is no longer live');
        this.store.assertRevision({ bindingId: binding.id, revision: binding.revision });
        if (action.kind === 'session' && action.operation === 'status') {
          const status = this.outputStore?.getStatusMessage({ bindingId: binding.id, bindingRevision: binding.revision });
          if (status && io.adoptMessage && io.updateMessage) {
            await io.adoptMessage({ ts: status.slackMessageTs });
            await io.updateMessage({ ...buildSessionStatus(current), ts: status.slackMessageTs });
          } else if (!this.outputStore) await io.postMessage(buildSessionStatus(current));
          else await this.#notice(io, 'The session status card is initializing.');
        } else if (action.kind === 'session' && action.operation === 'publish') {
          if (!this.artifactPublisher) throw new Error('Explicit artifact publishing is not configured');
          const result = await this.artifactPublisher.publish({ native: binding.native, filename: action.filename, ...binding.slack });
          if (result?.status !== 'published') throw new Error('Artifact upload was not confirmed');
          await this.#notice(io, 'Published the requested output artifact.');
        } else if (action.kind === 'btw') {
          if (!this.meta) throw new Error('Separate session commentary is not configured');
          // Separate tool-free service; never pass through native.submit.
          const reply = await this.meta.respond({ bindingId: binding.id, text: action.text, snapshot: current });
          for (const message of buildSessionReply(reply, current)) await io.postMessage(message);
        } else if (action.kind === 'stop') {
          if (!current.capabilities?.includes('interrupt')) throw new Error('Native interruption is not available');
          const result = await this.native.interrupt({ native: binding.native, requestId: claim.id, cancelQueued: true });
          if (!['accepted', 'scheduled'].includes(result?.status)) throw new Error('Native delivery was not confirmed');
          if (result.status === 'scheduled') {
            this.store.markUncertain({ ...fence, reason: 'native_interrupt_requested_without_completion_receipt' });
            await this.#notice(io, 'Stop requested. Waiting for the native session to confirm it has stopped.');
            return { handled: true, disposition: 'scheduled' };
          }
          if (current.harness === 'claude') await this.#notice(io, 'Stop requested and bridge follow-ups canceled. Claude may restore interrupted input into its prompt; clear any restored draft before sending another Slack message.');
        } else {
          const delivery = action.kind === 'queue' ? 'queue' : 'steer';
          if (!current.capabilities?.includes(delivery)) throw new Error('Native delivery capability is unavailable');
          const files = event.attachments ?? [];
          if (files.length && !this.attachmentIntake) throw new Error('Native attachment intake is unavailable');
          const attachments = files.length ? await this.attachmentIntake({ native: binding.native, workspaceId: event.workspaceId, files }) : [];
          this.store.assertRevision({ bindingId: binding.id, revision: binding.revision });
          const result = await this.native.submit({ native: binding.native, text: action.text, attachments, delivery, requestId: claim.id });
          if (!['accepted', 'scheduled'].includes(result?.status)) throw new Error('Native delivery was not confirmed');
          const feedback = await this.#notice(io, action.kind === 'queue' ? `📥 Queued for ${current.harness}.` : `↗ Forwarded to ${current.harness}${files.length ? ` with ${files.length} attachment(s)` : ''}. Waiting for its response.`);
          if (feedback?.ts && action.kind !== 'queue' && this.outputStore) this.outputStore.setStatusMessage({ bindingId: binding.id, bindingRevision: binding.revision, slackMessageTs: feedback.ts, fingerprint: null });
          if (result.status === 'scheduled') {
            this.store.markUncertain({ ...fence, reason: 'native_scheduled_without_acceptance_receipt' });
            return { handled: true, disposition: 'scheduled' };
          }
        }
        this.store.markDelivered(fence);
        return { handled: true, disposition: 'delivered' };
      } catch (error) {
        console.warn('[session-bridge] session action not confirmed', error?.code ?? error?.name ?? 'unknown');
        // A timeout can follow accepted native input. Never blindly replay it.
        try { this.store.markUncertain({ ...fence, reason: 'delivery_not_confirmed' }); } catch { /* reattachment already fences/marks the claim */ }
        await this.#notice(io, 'The session action could not be confirmed. It was not retried; check the terminal before resending.', 'error');
        return { handled: true, disposition: 'uncertain' };
      }
    } catch (error) {
      console.warn('[session-bridge] bridge unavailable', error?.code ?? error?.name ?? 'unknown');
      await this.#notice(io, 'The session bridge is unavailable. This message was not sent to normal chat.', 'error');
      return { handled: true, disposition: 'unavailable' };
    }
  }

  async #load({ event, action, io, source }) {
    const prior = this.store.getInbound(messageIdentity(event));
    if (prior) {
      if (['claimed', 'uncertain'].includes(prior.state)) await this.#notice(io, 'This connection request already has an unconfirmed outcome. Check !session status before trying a new request.', 'error');
      return { handled: true, disposition: 'duplicate', deliveryState: prior.state };
    }
    const sessions = await this.native.listLive();
    const numbered = /^\d{1,4}$/.test(action.handle);
    const listed = numbered ? this.store.getSessionList({ slack: slackThread(event), userId: event.userId })[Number(action.handle) - 1] : null;
    const selected = sessions.find((candidate) => numbered
      ? listed && candidate.handle === listed.handle && sameNative(candidate.native, listed.native)
      : candidate.handle === action.handle);
    if (!selected) {
      await this.#notice(io, 'That handle is not an eligible live Herdr session. Run !session list again.', 'error');
      return { handled: true, disposition: 'not_found' };
    }
    const expectedCursor = this.outputStore?.getCursor({ native: selected.native }) ?? null;
    const bootstrapCursor = this.native.bootstrap ? await this.native.bootstrap(selected.native) : null;
    const current = await this.native.getLive(selected.native);
    if (!current || !sameNative(current.native, selected.native)) throw new Error('Native session changed during selection');
    // Attach and its inbound receipt are one SQLite transaction. A concurrent
    // Slack retry must not displace the binding created by the first request.
    const result = this.store.db.transaction(() => {
      if (this.store.getInbound(messageIdentity(event))) return null;
      const attached = this.lifecycle.attach({ native: selected.native, slack: slackThread(event), actorUserId: event.userId });
      const { claim } = this.store.claimInbound({ slackMessage: messageIdentity(event), bindingId: attached.binding.id, bindingRevision: attached.binding.revision, ingressSurface: source });
      this.store.markDelivered({ claimId: claim.id, bindingId: attached.binding.id, bindingRevision: attached.binding.revision });
      if (this.outputStore && bootstrapCursor) {
        this.outputStore.enqueueBatchAndAdvance({ native: selected.native, expectedCursor, cursor: bootstrapCursor, events: [], bindingId: attached.binding.id, bindingRevision: attached.binding.revision });
      }
      return attached;
    }).immediate();
    if (!result) return { handled: true, disposition: 'duplicate' };
    await this.#notice(io, `Synced thread connected to ${current.harness ?? 'the native session'}. Reply here normally—no @mention needed. Messages and attached files are forwarded automatically. Use session detach to disconnect.`);
    if (this.artifactPublisher?.describe) {
      try {
        const { directory } = await this.artifactPublisher.describe({ native: selected.native });
        await this.#notice(io, `Files saved to ${directory} can be posted here with session publish <filename>.`);
      } catch (error) {
        console.warn('[session-bridge] export directory unavailable', error?.code ?? error?.name ?? 'unknown');
      }
    }
    if (current.harness === 'claude') {
      await this.#notice(io, 'Claude v1: do not leave an unsent draft in the terminal prompt while sending from Slack. Slack input is pasted into that same prompt and submitted.');
    }
    if (current.lastFinal) {
      for (const message of buildSessionReply(current.lastFinal, current)) await io.postMessage(message);
    }
    if (!this.outputStore) await io.postMessage(buildSessionStatus(current));
    // Closing-link delivery needs the separate outbox, not credentials or an
    // arbitrary-channel callback on the inbound thread transport.
    return { handled: true, disposition: 'loaded', binding: result.binding, displaced: result.displaced };
  }

  async routeWatchedThread() {
    // Direct Slack ingress owns input receipts; the dedicated output pump owns
    // native replies. The ordinary conversational watcher must not answer here.
    return { handled: true, disposition: 'native_bridge_owned' };
  }

  // bridgeTone lets non-Slack sinks render notices as status rows; Slack IO
  // forwards only text and blocks.
  async #notice(io, value, tone = 'notice') {
    let posted;
    for (const message of buildSessionReply(value)) {
      message.blocks = message.blocks.filter((block) => block.type !== 'context');
      message.bridgeTone = tone;
      posted = await io.postMessage(message);
    }
    return posted;
  }
}

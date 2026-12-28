import { parseSessionControl } from './ingress-policy.mjs';

export function createUnavailableSessionRuntime({ notice }) {
  if (typeof notice !== 'string' || !notice.trim()) throw new Error('A session unavailable notice is required');
  return {
    async routeInbound({ event, identity, io }) {
      const control = parseSessionControl(event?.text);
      if (control?.kind !== 'session' && !(control?.kind === 'invalid_control' && control.control === 'session')) return { handled: false };
      if (identity?.canonicalAdmin !== true) return { handled: false };
      const text = event.isDm === true ? notice : 'Live terminal sessions are only available from your DM with this bot.';
      await io.postMessage({ text });
      return { handled: true, disposition: 'unavailable' };
    },
    toolsAvailable: false,
    unavailableNotice: notice,
    hasBinding: () => false,
    async routeWatchedThread() { return { handled: false }; },
  };
}

const channelName = 'gallerygo:session-hints:v1';
const changed = 'session-may-have-changed';

let channel: BroadcastChannel | undefined;
let revision = 0;
const listeners = new Set<() => void>();

// Hints contain no account or token data and are never treated as authentication.
export function sessionHintRevision() {
  return revision;
}

export function requestSessionRevalidation() {
  revision++;
  for (const callback of listeners) callback();
}

export function watchSessionHints(listener: () => void) {
  const registered = () => listener();
  listeners.add(registered);
  if (!channel) {
    try {
      channel = new BroadcastChannel(channelName);
      channel.onmessage = (event: MessageEvent<unknown>) => {
        if (event.data === changed) requestSessionRevalidation();
      };
    } catch {
      // Private browsing or an unsupported browser may disable the channel.
    }
  }
  return () => {
    listeners.delete(registered);
    if (listeners.size === 0 && channel) {
      channel.close();
      channel = undefined;
    }
  };
}

export function publishSessionHint() {
  try {
    channel?.postMessage(changed);
  } catch {
    // Session requests must still work when cross-tab messaging is unavailable.
  }
}

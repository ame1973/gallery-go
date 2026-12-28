import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { changePassword, signIn, signOut } from './api';
import { publishSessionHint, sessionHintRevision, watchSessionHints } from './session-signal';

class Channel {
  static instances: Channel[] = [];
  readonly sent: unknown[] = [];
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  closed = false;
  failSend = false;

  constructor(readonly name: string) {
    Channel.instances.push(this);
  }
  postMessage(data: unknown) {
    if (this.failSend) throw new Error('channel unavailable');
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  receive(data: unknown) {
    this.onmessage?.({ data } as MessageEvent<unknown>);
  }
}

const actor = { id: 'account', scope_id: 'scope', session_id: 'session', active: true };
const user = {
  ...actor,
  username: 'owner',
  role: 'user',
  version: 1,
  download_original: false,
};
const csrf = {
  user_id: actor.id,
  scope_id: actor.scope_id,
  session_id: actor.session_id,
  token: 'a'.repeat(43),
};
const disposers: Array<() => void> = [];

function subscribe(listener = vi.fn()) {
  disposers.push(watchSessionHints(listener));
  return { listener, channel: Channel.instances.at(-1)! };
}

beforeEach(() => {
  Channel.instances = [];
  vi.stubGlobal('BroadcastChannel', Channel);
});
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

describe('cross-tab session hints', () => {
  it('sends only a constant hint and accepts no unrecognized message', () => {
    const { listener, channel } = subscribe();
    const before = sessionHintRevision();
    channel.receive({ user, token: csrf.token });
    channel.receive('unexpected');
    expect(listener).not.toHaveBeenCalled();
    expect(sessionHintRevision()).toBe(before);
    channel.receive('session-may-have-changed');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(sessionHintRevision()).toBe(before + 1);
    publishSessionHint();
    expect(channel.sent).toEqual(['session-may-have-changed']);
  });

  it('shares and closes the channel when its final observer unmounts', () => {
    const one = watchSessionHints(vi.fn());
    const two = watchSessionHints(vi.fn());
    const channel = Channel.instances[0]!;
    expect(Channel.instances).toHaveLength(1);
    one();
    expect(channel.closed).toBe(false);
    two();
    expect(channel.closed).toBe(true);
  });

  it('keeps working when channel creation or posting is unavailable', () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const dispose = watchSessionHints(vi.fn());
    expect(() => publishSessionHint()).not.toThrow();
    dispose();
    vi.stubGlobal('BroadcastChannel', Channel);
    const { channel } = subscribe();
    channel.failSend = true;
    expect(() => publishSessionHint()).not.toThrow();
  });

  it('announces a successful or uncertain login, but not a known rejection', async () => {
    const { channel } = subscribe();
    const replies = [
      () => Response.json(user),
      () => Response.json(user), // Successful cookie confirmation.
      () => Response.json({ code: 'INVALID_CREDENTIALS' }, { status: 401 }),
      () => Response.json({ code: 'INTERNAL_ERROR' }, { status: 503 }),
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => replies.shift()!()),
    );
    const input = { username: 'owner', password: 'a private test password' };
    await signIn(input);
    expect(channel.sent).toEqual(['session-may-have-changed']);
    await expect(signIn(input)).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(channel.sent).toHaveLength(1);
    await expect(signIn(input)).rejects.toMatchObject({ code: 'LOGIN_UNCERTAIN' });
    expect(channel.sent).toHaveLength(2);
  });

  it.each(['logout', 'password'] as const)(
    'announces a completed %s attempt after the write starts',
    async (action) => {
      const { channel } = subscribe();
      vi.stubGlobal(
        'fetch',
        vi.fn(async (request: Request) => {
          if (new URL(request.url).pathname.endsWith('/auth/csrf')) return Response.json(csrf);
          return action === 'logout'
            ? new Response(null, { status: 204 })
            : Response.json({ ...user, scope_id: 'new-scope', version: 2 });
        }),
      );
      if (action === 'logout') await signOut(actor);
      else await changePassword(actor, { old_password: 'old', new_password: 'new' });
      expect(channel.sent).toEqual(['session-may-have-changed']);
    },
  );

  it.each(['logout', 'password'] as const)(
    'announces an uncertain %s result after the request starts',
    async (action) => {
      const { channel } = subscribe();
      vi.stubGlobal(
        'fetch',
        vi.fn(async (request: Request) => {
          if (new URL(request.url).pathname.endsWith('/auth/csrf')) return Response.json(csrf);
          throw new TypeError('transport failed');
        }),
      );
      const attempt =
        action === 'logout'
          ? signOut(actor)
          : changePassword(actor, { old_password: 'old', new_password: 'new' });
      await expect(attempt).rejects.toThrow();
      expect(channel.sent).toEqual(['session-may-have-changed']);
    },
  );

  it('does not announce a write blocked by a mismatched CSRF identity', async () => {
    const { channel } = subscribe();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ ...csrf, session_id: 'different-session' })),
    );
    await expect(signOut(actor)).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(channel.sent).toEqual([]);
  });
});

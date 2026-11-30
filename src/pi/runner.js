import { createAgentSession, SessionManager } from '@earendil-works/pi-coding-agent';

// Run a fresh, headless pi session for one batch of review work. Sessions are
// not reused: each send/apply gets a clean context and re-receives everything
// it needs (comments, code snapshots, prior proposals).

export async function runPi({ cwd, prompt, onText }) {
  const { session } = await createAgentSession({
    cwd,
    sessionManager: SessionManager.inMemory(),
    tools: ['read', 'edit', 'bash', 'write'],
  });

  let full = '';
  const unsubscribe = session.subscribe((event) => {
    if (
      event.type === 'message_update' &&
      event.assistantMessageEvent?.type === 'text_delta'
    ) {
      const delta = event.assistantMessageEvent.delta;
      full += delta;
      if (onText) onText(delta);
    }
  });

  try {
    await session.prompt(prompt);
  } finally {
    unsubscribe();
    if (typeof session.dispose === 'function') {
      await session.dispose();
    }
  }
  return full;
}

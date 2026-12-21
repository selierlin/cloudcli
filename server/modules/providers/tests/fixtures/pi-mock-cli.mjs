#!/usr/bin/env node
// Mock of the Pi CLI for runtime tests.
//
// Modes:
//   PI_MOCK_MODE=rpc  (default)  speak `--mode rpc`: newline-delimited commands
//                                on stdin, events and `response` lines on stdout
//   anything else               the retired one-shot `--mode json -p` stream, kept
//                                so the history/normalization tests still have a
//                                producer for those payload shapes
//
// RPC behavior is selected by MOCK_MODE:
//   success | streaming | error-message-exit0 | error-then-success |
//   startup-error | hang | steer-echo | handled
//
// When PI_MOCK_ARGS_FILE is set, the full argv (excluding node/script) is
// written there so tests can assert the spawn arguments precisely.
import fs from 'node:fs';

const args = process.argv.slice(2);
const readArg = (name) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : null;
};
const resumed = readArg('--session');
const model = readArg('--model');
const thinking = readArg('--thinking');
const modeArg = readArg('--mode');
const sid = resumed || 'mock-session-uuid';

if (process.env.PI_MOCK_ARGS_FILE) {
  fs.writeFileSync(process.env.PI_MOCK_ARGS_FILE, JSON.stringify(args, null, 2));
}

const emit = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

if (modeArg === 'rpc') {
  runRpc();
} else {
  runOneShot();
  process.exit(0);
}

function runRpc() {
  const mode = process.env.MOCK_MODE || 'success';
  const respond = (command, data, id) => emit({
    ...(id ? { id } : {}),
    type: 'response',
    command,
    success: true,
    ...(data === undefined ? {} : { data }),
  });
  const respondError = (command, error, id) => emit({
    ...(id ? { id } : {}),
    type: 'response',
    command,
    success: false,
    error,
  });

  const assistantMessage = (extra = {}) => ({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'mock thinking' },
      {
        type: 'text',
        text: (resumed ? `RESUMED:${resumed}:` : 'OK:')
          + (model ? ` MODEL:${model}` : '')
          + (thinking ? ` THINKING:${thinking}` : ''),
      },
    ],
    api: 'anthropic-messages',
    provider: 'ark',
    model: 'deepseek-v4-flash',
    stopReason: 'stop',
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
    timestamp: Date.now(),
    ...extra,
  });

  const settle = (aborted = false) => {
    emit({ type: 'agent_end', messages: [], willRetry: false });
    emit({ type: 'agent_settled', aborted });
  };

  const runPrompt = (message, streamingBehavior) => {
    if (streamingBehavior) {
      // A steered message joins the running turn: echo the queue update, then
      // the user message when the model reads it.
      emit({ type: 'queue_update', steering: [message], followUp: [] });
      emit({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: message }], timestamp: Date.now() } });
      emit({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: message }], timestamp: Date.now() } });
      emit({ type: 'queue_update', steering: [], followUp: [] });
      return;
    }

    emit({ type: 'agent_start' });
    emit({ type: 'turn_start' });
    emit({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: message }], timestamp: Date.now() } });
    emit({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: message }], timestamp: Date.now() } });

    if (mode === 'hang') {
      setInterval(() => {}, 1000);
      return;
    }
    if (mode === 'error-message-exit0') {
      emit({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'API error 401, api key: sk-12345 invalid',
          timestamp: Date.now(),
        },
      });
      emit({ type: 'turn_end', message: assistantMessage() });
      settle();
      return;
    }
    if (mode === 'error-then-success') {
      emit({
        type: 'message_end',
        message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'retrying after transient failure', timestamp: Date.now() },
      });
      emit({ type: 'message_end', message: assistantMessage() });
      emit({ type: 'turn_end', message: assistantMessage() });
      settle();
      return;
    }
    if (mode === 'streaming') {
      const full = assistantMessage();
      const thinkingText = full.content[0].thinking;
      const replyText = full.content[1].text;
      const splitAt = Math.ceil(replyText.length / 2);
      emit({ type: 'message_start', message: { role: 'assistant' } });
      emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: thinkingText } });
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: replyText.slice(0, splitAt) } });
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: replyText.slice(splitAt) } });
      emit({ type: 'message_end', message: full });
      emit({ type: 'turn_end', message: full });
      settle();
      return;
    }
    if (mode === 'steer-echo') {
      // Waits for a `steer` command before answering, which is what a real turn
      // does while a tool runs.
      pendingSteer = () => {
        emit({ type: 'message_end', message: assistantMessage() });
        emit({ type: 'turn_end', message: assistantMessage() });
        settle();
      };
      return;
    }

    emit({ type: 'message_end', message: assistantMessage() });
    emit({ type: 'turn_end', message: assistantMessage() });
    settle();
  };

  let pendingSteer = null;

  const onLine = (line) => {
    if (!line.trim()) {
      return;
    }
    let command;
    try {
      command = JSON.parse(line);
    } catch {
      return;
    }
    const id = command.id;
    switch (command.type) {
      case 'get_state':
        respond('get_state', {
          model: { provider: 'ark', id: 'deepseek-v4-flash' },
          thinkingLevel: thinking || 'off',
          isStreaming: false,
          isCompacting: false,
          steeringMode: 'all',
          followUpMode: 'one-at-a-time',
          // A resume whose project path no longer matches forks the session, so
          // Pi reports an id other than the one it was asked to resume.
          sessionId: process.env.PI_MOCK_STATE_SESSION_ID || sid,
          messageCount: 0,
          pendingMessageCount: 0,
        }, id);
        return;
      case 'prompt': {
        respond('prompt', { disposition: mode === 'handled' ? 'handled' : 'started' }, id);
        if (mode === 'handled') {
          return;
        }
        runPrompt(command.message, command.streamingBehavior);
        return;
      }
      case 'steer':
        respond('steer', { disposition: 'queued' }, id);
        // Tests assert the payload the runtime built, including image blocks.
        if (process.env.PI_MOCK_STEER_FILE) {
          fs.writeFileSync(process.env.PI_MOCK_STEER_FILE, JSON.stringify({
            message: command.message,
            imageCount: Array.isArray(command.images) ? command.images.length : 0,
          }));
        }
        if (pendingSteer) {
          const finish = pendingSteer;
          pendingSteer = null;
          runPrompt(command.message, 'steer');
          finish();
        } else {
          runPrompt(command.message, 'steer');
        }
        return;
      case 'abort':
        respond('abort', undefined, id);
        emit({ type: 'turn_end', message: { role: 'assistant', content: [] } });
        settle(true);
        return;
      case 'extension_ui_response':
        return;
      default:
        respondError(command.type, `Unknown command: ${command.type}`, id);
        return;
    }
  };

  if (mode === 'startup-error') {
    process.stderr.write('Error: Unknown provider definitely-missing\n');
    process.exit(1);
  }

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf('\n');
      onLine(line);
    }
  });
  // Pi shuts down on stdin EOF.
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));
}

function runOneShot() {
  const mode = process.env.MOCK_MODE || 'success';
  const doubleDashIndex = args.indexOf('--');
  const prompt = doubleDashIndex >= 0 ? args.slice(doubleDashIndex + 1).join(' ') : '';
  const attachments = args.filter((arg) => arg.startsWith('@'));

  const emitHeader = () => emit({
    type: 'session',
    version: 3,
    id: sid,
    timestamp: '2026-09-09T08:00:00.000Z',
    cwd: process.cwd(),
  });

  const assistantMessage = (extra = {}) => ({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'mock thinking' },
      {
        type: 'text',
        text: (resumed ? `RESUMED:${resumed}:` : 'OK:') + prompt
          + (model ? ` MODEL:${model}` : '')
          + (thinking ? ` THINKING:${thinking}` : '')
          + (attachments.length ? ` ATTACH:${attachments.join(',')}` : ''),
      },
    ],
    api: 'anthropic-messages',
    provider: 'ark',
    model: 'deepseek-v4-flash',
    stopReason: 'stop',
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: Date.now(),
    ...extra,
  });

  const emitTail = () => {
    emit({ type: 'agent_end', messages: [] });
    emit({ type: 'agent_settled' });
  };

  emitHeader();
  if (mode === 'hang') {
    emit({ type: 'agent_start' });
    emit({ type: 'turn_start' });
    emit({ type: 'message_end', message: { role: 'user', content: prompt, timestamp: Date.now() } });
    setInterval(() => {}, 1000);
  } else if (mode === 'streaming') {
    const full = assistantMessage();
    const thinkingText = full.content[0].thinking;
    const replyText = full.content[1].text;
    const splitAt = Math.ceil(replyText.length / 2);
    emit({ type: 'agent_start' });
    emit({ type: 'turn_start' });
    emit({ type: 'message_start', message: { role: 'user', content: prompt, timestamp: Date.now() } });
    emit({ type: 'message_end', message: { role: 'user', content: prompt, timestamp: Date.now() } });
    emit({ type: 'message_start', message: { role: 'assistant' } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: thinkingText } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: thinkingText } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 1 } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: replyText.slice(0, splitAt) } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: replyText.slice(splitAt) } });
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 1, content: replyText } });
    emit({ type: 'message_end', message: full });
    emitTail();
  } else if (mode === 'startup-error') {
    process.stderr.write('Error: Unknown provider definitely-missing\n');
    process.exit(1);
  } else {
    emit({ type: 'agent_start' });
    emit({ type: 'turn_start' });
    emit({ type: 'message_end', message: { role: 'user', content: prompt, timestamp: Date.now() } });
    emit({ type: 'message_end', message: assistantMessage() });
    emitTail();
  }
}

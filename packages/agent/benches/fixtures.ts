/**
 * Hermetic fixtures for the benchmarks: a fake OpenRouter HTTP transport that
 * answers every request with a canned Server-Sent Events stream in the real
 * wire format (snake_case JSON), so `callModel` runs the full request
 * serialization, SSE parsing, SDK schema validation, and agent stream
 * handling without touching the network.
 */
import { OpenRouterCore } from '@openrouter/sdk/core';
import { HTTPClient } from '@openrouter/sdk/lib/http';

type WireEvent = Record<string, unknown> & {
  type: string;
};

type WireOutputItem = Record<string, unknown>;

function wireResponse(id: string, output: WireOutputItem[]): Record<string, unknown> {
  return {
    id,
    object: 'response',
    created_at: 0,
    completed_at: 0,
    model: 'bench/model',
    status: 'completed',
    output,
    error: null,
    incomplete_details: null,
    temperature: null,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    metadata: null,
    instructions: null,
    tools: [],
    tool_choice: 'auto',
    parallel_tool_calls: true,
    usage: {
      input_tokens: 1200,
      input_tokens_details: {
        cached_tokens: 0,
      },
      output_tokens: 400,
      output_tokens_details: {
        reasoning_tokens: 0,
      },
      total_tokens: 1600,
    },
  };
}

/** Deterministic text of roughly `words` words. */
export function makeText(words: number): string {
  const vocab = [
    'the',
    'agent',
    'streams',
    'tokens',
    'from',
    'a',
    'model',
    'and',
    'calls',
    'tools',
    'until',
    'done',
  ];
  const out: string[] = [];
  for (let i = 0; i < words; i++) {
    out.push(vocab[(i * 7 + 3) % vocab.length] as string);
  }
  return out.join(' ');
}

/** Split a string into chunks of about `size` characters, like token deltas. */
function chunk(text: string, size: number): string[] {
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    parts.push(text.slice(i, i + size));
  }
  return parts;
}

/** Events for one assistant message streamed as text deltas. */
export function textResponseEvents(id: string, text: string): WireEvent[] {
  const itemId = `msg_${id}`;
  const events: WireEvent[] = [];
  let seq = 0;
  const response = wireResponse(id, []);
  events.push({
    type: 'response.created',
    response: {
      ...response,
      status: 'in_progress',
    },
    sequence_number: seq++,
  });
  events.push({
    type: 'response.output_item.added',
    output_index: 0,
    item: {
      type: 'message',
      id: itemId,
      role: 'assistant',
      status: 'in_progress',
      content: [],
    },
    sequence_number: seq++,
  });
  for (const delta of chunk(text, 4)) {
    events.push({
      type: 'response.output_text.delta',
      item_id: itemId,
      output_index: 0,
      content_index: 0,
      delta,
      logprobs: [],
      sequence_number: seq++,
    });
  }
  const message = {
    type: 'message',
    id: itemId,
    role: 'assistant',
    status: 'completed',
    content: [
      {
        type: 'output_text',
        text,
        annotations: [],
      },
    ],
  };
  events.push({
    type: 'response.output_text.done',
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    text,
    logprobs: [],
    sequence_number: seq++,
  });
  events.push({
    type: 'response.output_item.done',
    output_index: 0,
    item: message,
    sequence_number: seq++,
  });
  events.push({
    type: 'response.completed',
    response: wireResponse(id, [
      message,
    ]),
    sequence_number: seq++,
  });
  return events;
}

export interface WireToolCall {
  name: string;
  arguments: string;
}

/** Events for a turn where the model calls tools, arguments streamed as deltas. */
export function toolCallResponseEvents(id: string, calls: WireToolCall[]): WireEvent[] {
  const events: WireEvent[] = [];
  let seq = 0;
  events.push({
    type: 'response.created',
    response: {
      ...wireResponse(id, []),
      status: 'in_progress',
    },
    sequence_number: seq++,
  });
  const items: WireOutputItem[] = [];
  calls.forEach((call, index) => {
    const itemId = `fc_${id}_${index}`;
    const callId = `call_${id}_${index}`;
    events.push({
      type: 'response.output_item.added',
      output_index: index,
      item: {
        type: 'function_call',
        id: itemId,
        call_id: callId,
        name: call.name,
        arguments: '',
        status: 'in_progress',
      },
      sequence_number: seq++,
    });
    for (const delta of chunk(call.arguments, 6)) {
      events.push({
        type: 'response.function_call_arguments.delta',
        item_id: itemId,
        output_index: index,
        delta,
        sequence_number: seq++,
      });
    }
    events.push({
      type: 'response.function_call_arguments.done',
      item_id: itemId,
      output_index: index,
      name: call.name,
      arguments: call.arguments,
      sequence_number: seq++,
    });
    const item = {
      type: 'function_call',
      id: itemId,
      call_id: callId,
      name: call.name,
      arguments: call.arguments,
      status: 'completed',
    };
    items.push(item);
    events.push({
      type: 'response.output_item.done',
      output_index: index,
      item,
      sequence_number: seq++,
    });
  });
  events.push({
    type: 'response.completed',
    response: wireResponse(id, items),
    sequence_number: seq++,
  });
  return events;
}

/** Pre-encode events as one SSE body, so encoding is not part of the measurement. */
export function encodeSse(events: WireEvent[]): Uint8Array {
  let body = '';
  for (const event of events) {
    body += `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  }
  body += 'data: [DONE]\n\n';
  return new TextEncoder().encode(body);
}

/**
 * An OpenRouter client whose transport replays `turns` in order, one SSE body
 * per request, cycling back to the first turn after the last one.
 */
export function makeReplayClient(turns: Uint8Array[]): OpenRouterCore {
  let next = 0;
  const httpClient = new HTTPClient();
  httpClient.request = async (): Promise<Response> => {
    const body = turns[next % turns.length] as Uint8Array;
    next++;
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
      },
    });
  };
  return new OpenRouterCore({
    apiKey: 'bench-key',
    httpClient,
    retryConfig: {
      strategy: 'none',
    },
  });
}

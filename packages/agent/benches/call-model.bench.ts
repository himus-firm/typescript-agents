/**
 * End-to-end `callModel` benchmarks over a fake streaming transport: request
 * building, SSE parsing and validation, stream fan-out, and the tool loop.
 * The network is replaced by canned responses, so only the SDK's own CPU
 * work is measured.
 */
import { bench, describe } from 'vitest';
import { z } from 'zod/v4';
import { callModel } from '../src/inner-loop/call-model.js';
import { stepCountIs } from '../src/lib/stop-conditions.js';
import { tool } from '../src/lib/tool.js';
import {
  encodeSse,
  makeReplayClient,
  makeText,
  textResponseEvents,
  toolCallResponseEvents,
} from './fixtures.js';

const shortText = encodeSse(textResponseEvents('short', makeText(50)));
const longText = encodeSse(textResponseEvents('long', makeText(500)));

const weatherTool = tool({
  name: 'get_weather',
  description: 'Get the current weather for a city',
  inputSchema: z.object({
    city: z.string(),
    unit: z.enum([
      'celsius',
      'fahrenheit',
    ]),
    days: z.number().int().min(1).max(14).optional(),
  }),
  outputSchema: z.object({
    city: z.string(),
    temperature: z.number(),
    conditions: z.string(),
  }),
  execute: async (input) => ({
    city: input.city,
    temperature: 21,
    conditions: 'sunny',
  }),
});

const searchTool = tool({
  name: 'search_docs',
  description: 'Search the documentation',
  inputSchema: z.object({
    query: z.string(),
    filters: z
      .object({
        section: z.string().optional(),
        tags: z.array(z.string()).optional(),
      })
      .optional(),
    limit: z.number().int().default(10),
  }),
  execute: async (input) => ({
    results: Array.from(
      {
        length: 5,
      },
      (_, i) => ({
        title: `${input.query} result ${i}`,
        url: `https://example.com/docs/${i}`,
      }),
    ),
  }),
});

const tools = [
  weatherTool,
  searchTool,
] as const;

const cities = [
  'Paris',
  'Tokyo',
  'Lima',
  'Oslo',
];

// Three model turns: two tool-calling turns (parallel calls with streamed
// arguments), then a final text answer.
const toolLoopTurns = [
  encodeSse(
    toolCallResponseEvents(
      'turn1',
      cities.map((city) => ({
        name: 'get_weather',
        arguments: JSON.stringify({
          city,
          unit: 'celsius',
          days: 3,
        }),
      })),
    ),
  ),
  encodeSse(
    toolCallResponseEvents('turn2', [
      {
        name: 'search_docs',
        arguments: JSON.stringify({
          query: 'weather comparison across cities',
          filters: {
            section: 'guides',
            tags: [
              'weather',
              'travel',
            ],
          },
        }),
      },
    ]),
  ),
  encodeSse(textResponseEvents('turn3', makeText(200))),
];

describe('callModel', () => {
  const shortClient = makeReplayClient([
    shortText,
  ]);
  bench('getText, short streamed answer', async () => {
    await callModel(shortClient, {
      model: 'bench/model',
      input: 'Say hello',
    }).getText();
  });

  const longClient = makeReplayClient([
    longText,
  ]);
  bench('getText, long streamed answer', async () => {
    await callModel(longClient, {
      model: 'bench/model',
      input: 'Write an essay',
    }).getText();
  });

  const streamClient = makeReplayClient([
    longText,
  ]);
  bench('getTextStream, long streamed answer', async () => {
    const result = callModel(streamClient, {
      model: 'bench/model',
      input: 'Write an essay',
    });
    let length = 0;
    for await (const delta of result.getTextStream()) {
      length += delta.length;
    }
    if (length === 0) {
      throw new Error('empty stream');
    }
  });

  const toolClient = makeReplayClient(toolLoopTurns);
  bench('tool loop, 3 turns with 5 tool calls', async () => {
    await callModel(toolClient, {
      model: 'bench/model',
      input: 'Compare the weather in four cities and find a guide',
      tools,
      stopWhen: stepCountIs(5),
    }).getText();
  });

  const multiConsumerClient = makeReplayClient(toolLoopTurns);
  bench('tool loop, concurrent text and items streams', async () => {
    const result = callModel(multiConsumerClient, {
      model: 'bench/model',
      input: 'Compare the weather in four cities and find a guide',
      tools,
      stopWhen: stepCountIs(5),
    });
    const drain = async (stream: AsyncIterable<unknown>) => {
      for await (const _ of stream) {
        // consume
      }
    };
    await Promise.all([
      drain(result.getTextStream()),
      drain(result.getItemsStream()),
      result.getResponse(),
    ]);
  });
});

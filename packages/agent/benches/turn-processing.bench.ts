/**
 * Benchmarks for the CPU work the agent does around each model turn:
 * converting chat histories, building tool definitions from Zod schemas,
 * converting MCP JSON Schemas, persisting conversation state, and doom-loop
 * detection.
 */
import type * as models from '@openrouter/sdk/models';
import { bench, describe } from 'vitest';
import { z } from 'zod/v4';
import type { ClaudeMessageParam } from '../src/api-shape-helpers/claude-message.js';
import { fromClaudeMessages } from '../src/lib/anthropic-compat.js';
import { fromChatMessages } from '../src/lib/chat-compat.js';
import {
  createInitialState,
  deserializeConversationState,
  serializeConversationState,
} from '../src/lib/conversation-state.js';
import {
  canonicalizeKeyMaterial,
  DoomLoopMonitor,
  detectTextRepetition,
  fingerprintToolCall,
  resolveDoomLoopOption,
} from '../src/lib/doom-loop.js';
import { tool } from '../src/lib/tool.js';
import { convertToolsToAPIFormat } from '../src/lib/tool-executor.js';
import { convertMcpInputSchema } from '../src/mcp/schema/json-schema-to-zod.js';
import { makeText } from './fixtures.js';

const TURNS = 50;

// A long agent conversation in chat-completions format: user prompt,
// assistant tool call, tool result, assistant answer, repeated.
const chatHistory: models.ChatMessages[] = [
  {
    role: 'system',
    content: 'You are a helpful assistant.',
  },
];
const claudeHistory: ClaudeMessageParam[] = [];
for (let i = 0; i < TURNS; i++) {
  const args = {
    query: `question ${i}`,
    page: i,
  };
  chatHistory.push(
    {
      role: 'user',
      content: `Question number ${i}: ${makeText(30)}`,
    },
    {
      role: 'assistant',
      content: null,
      toolCalls: [
        {
          id: `call_${i}`,
          type: 'function',
          function: {
            name: 'search',
            arguments: JSON.stringify(args),
          },
        },
      ],
    },
    {
      role: 'tool',
      toolCallId: `call_${i}`,
      content: makeText(80),
    },
    {
      role: 'assistant',
      content: makeText(60),
    },
  );
  claudeHistory.push(
    {
      role: 'user',
      content: `Question number ${i}: ${makeText(30)}`,
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: 'Let me search for that.',
        },
        {
          type: 'tool_use',
          id: `toolu_${i}`,
          name: 'search',
          input: args,
        },
      ],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: `toolu_${i}`,
          content: makeText(80),
        },
      ],
    },
    {
      role: 'assistant',
      content: makeText(60),
    },
  );
}

describe('input conversion', () => {
  bench('fromChatMessages, 50-turn history', () => {
    fromChatMessages(chatHistory);
  });

  bench('fromClaudeMessages, 50-turn history', () => {
    fromClaudeMessages(claudeHistory);
  });
});

const address = z.object({
  street: z.string(),
  city: z.string(),
  postalCode: z.string().regex(/^[0-9]{5}$/),
  country: z.enum([
    'FR',
    'DE',
    'US',
    'JP',
  ]),
});

// Tool definitions are rebuilt from their Zod schemas for every request.
const toolSet = Array.from(
  {
    length: 20,
  },
  (_, i) =>
    tool({
      name: `tool_${i}`,
      description: `Tool number ${i}`,
      inputSchema: z.object({
        id: z.string().describe('Identifier of the record'),
        limit: z.number().int().min(1).max(100).default(20),
        tags: z.array(z.string()).optional(),
        address: address.optional(),
        mode: z.union([
          z.literal('fast'),
          z.literal('accurate'),
        ]),
        filters: z
          .array(
            z.object({
              field: z.string(),
              op: z.enum([
                'eq',
                'neq',
                'lt',
                'gt',
              ]),
              value: z.union([
                z.string(),
                z.number(),
                z.boolean(),
              ]),
            }),
          )
          .optional(),
      }),
      execute: async () => ({
        ok: true,
      }),
    }),
);

// A typical MCP tool input schema, as sent by a server in tools/list.
const mcpSchema: Record<string, unknown> = {
  type: 'object',
  properties: {
    repository: {
      type: 'string',
      description: 'owner/name',
    },
    title: {
      type: 'string',
    },
    body: {
      type: 'string',
    },
    labels: {
      type: 'array',
      items: {
        type: 'string',
      },
    },
    assignees: {
      type: 'array',
      items: {
        $ref: '#/$defs/user',
      },
    },
    priority: {
      type: 'string',
      enum: [
        'low',
        'medium',
        'high',
      ],
    },
    due: {
      anyOf: [
        {
          type: 'string',
          format: 'date-time',
        },
        {
          type: 'null',
        },
      ],
    },
  },
  required: [
    'repository',
    'title',
  ],
  $defs: {
    user: {
      type: 'object',
      properties: {
        login: {
          type: 'string',
        },
        id: {
          type: 'integer',
        },
      },
      required: [
        'login',
      ],
    },
  },
};

describe('tool schemas', () => {
  bench('convertToolsToAPIFormat, 20 Zod tools', () => {
    convertToolsToAPIFormat(toolSet);
  });

  bench('convertMcpInputSchema, MCP tool schema', () => {
    convertMcpInputSchema(mcpSchema);
  });
});

const state = createInitialState('conv_bench');
state.messages = fromChatMessages(chatHistory) as typeof state.messages;
const serializedState = serializeConversationState(state);

describe('conversation state', () => {
  bench('serializeConversationState, 50-turn history', () => {
    serializeConversationState(state);
  });

  bench('deserializeConversationState, 50-turn history', () => {
    deserializeConversationState(serializedState);
  });
});

const toolArgs = {
  query: 'compare weather across cities',
  filters: {
    tags: [
      'weather',
      'travel',
      'europe',
    ],
    range: {
      from: '2026-01-01',
      to: '2026-01-31',
    },
  },
  limit: 25,
  cities: [
    'Paris',
    'Tokyo',
    'Lima',
    'Oslo',
  ],
};

const repeatingText = `${makeText(400)} ${'I will try the search again. '.repeat(40)}`;
const plainText = makeText(2000);

const doomLoopConfig = resolveDoomLoopOption(true);
const roundCalls = [
  'Paris',
  'Tokyo',
  'Lima',
  'Oslo',
].map((city) => ({
  toolName: 'get_weather',
  keyMaterial: {
    city,
    unit: 'celsius',
  },
}));

describe('doom loop', () => {
  bench('canonicalizeKeyMaterial, nested arguments', () => {
    canonicalizeKeyMaterial(toolArgs);
  });

  bench('fingerprintToolCall, nested arguments', async () => {
    await fingerprintToolCall('search_docs', toolArgs);
  });

  bench('detectTextRepetition, repeating tail', () => {
    detectTextRepetition(repeatingText);
  });

  bench('detectTextRepetition, no repetition', () => {
    detectTextRepetition(plainText);
  });

  bench('DoomLoopMonitor, 10 rounds of 4 calls', async () => {
    const monitor = new DoomLoopMonitor(doomLoopConfig);
    for (let round = 1; round <= 10; round++) {
      await monitor.declareRound(round, roundCalls);
      for (const call of roundCalls) {
        await monitor.recordToolCall(call.toolName, call.keyMaterial, round);
      }
    }
  });
});

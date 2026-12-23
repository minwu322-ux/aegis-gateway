export type Protocol = 'openai-responses' | 'openai-chat' | 'anthropic';
export interface Message {
  readonly role: string;
  readonly content: string;
}
export interface CanonicalRequest {
  readonly model: string;
  readonly messages: readonly Message[];
  readonly stream: boolean;
  readonly maxTokens?: number;
  readonly temperature?: number;
}
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value))
    return value
      .map((v) => {
        const item = record(v);
        return typeof item.text === 'string' ? item.text : '';
      })
      .join('');
  return '';
}
export function fromProtocol(protocol: Protocol, input: unknown): CanonicalRequest {
  const obj = record(input);
  const model = typeof obj.model === 'string' ? obj.model : 'unknown';
  if (protocol === 'openai-chat')
    return {
      model,
      messages: Array.isArray(obj.messages)
        ? obj.messages.map((m) => {
            const r = record(m);
            return { role: typeof r.role === 'string' ? r.role : 'user', content: text(r.content) };
          })
        : [],
      stream: obj.stream === true,
      ...(typeof obj.max_tokens === 'number' ? { maxTokens: obj.max_tokens } : {}),
      ...(typeof obj.temperature === 'number' ? { temperature: obj.temperature } : {}),
    };
  if (protocol === 'anthropic') {
    const messages = Array.isArray(obj.messages)
      ? obj.messages.map((m) => {
          const r = record(m);
          return { role: typeof r.role === 'string' ? r.role : 'user', content: text(r.content) };
        })
      : [];
    if (typeof obj.system === 'string') messages.unshift({ role: 'system', content: obj.system });
    return {
      model,
      messages,
      stream: obj.stream === true,
      ...(typeof obj.max_tokens === 'number' ? { maxTokens: obj.max_tokens } : {}),
    };
  }
  const messages: Message[] = [];
  if (typeof obj.instructions === 'string')
    messages.push({ role: 'system', content: obj.instructions });
  if (Array.isArray(obj.input))
    for (const m of obj.input) {
      const r = record(m);
      messages.push({
        role: typeof r.role === 'string' ? r.role : 'user',
        content: text(r.content),
      });
    }
  else if (typeof obj.input === 'string') messages.push({ role: 'user', content: obj.input });
  return {
    model,
    messages,
    stream: obj.stream === true,
    ...(typeof obj.max_output_tokens === 'number' ? { maxTokens: obj.max_output_tokens } : {}),
  };
}
export function toProtocol(target: Protocol, request: CanonicalRequest): Record<string, unknown> {
  if (target === 'openai-chat')
    return {
      model: request.model,
      messages: request.messages,
      stream: request.stream,
      ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
      ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    };
  if (target === 'anthropic') {
    const system = request.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    return {
      model: request.model,
      ...(system ? { system } : {}),
      messages: request.messages.filter((m) => m.role !== 'system'),
      stream: request.stream,
      max_tokens: request.maxTokens ?? 1024,
    };
  }
  return {
    model: request.model,
    instructions: request.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n'),
    input: request.messages.filter((m) => m.role !== 'system'),
    stream: request.stream,
    ...(request.maxTokens === undefined ? {} : { max_output_tokens: request.maxTokens }),
  };
}
export function translateResponse(
  source: Protocol,
  target: Protocol,
  payload: unknown,
): Record<string, unknown> {
  const root = record(payload);
  const choice = record(Array.isArray(root.choices) ? root.choices[0] : undefined);
  const message = record(choice.message);
  let content = '';
  if (source === 'openai-chat') content = text(message.content);
  else if (source === 'anthropic') content = text(root.content);
  else {
    content = typeof root.output_text === 'string' ? root.output_text : '';
    if (!content && Array.isArray(root.output))
      content = root.output
        .flatMap((item) => {
          const output = record(item);
          return Array.isArray(output.content)
            ? output.content.map((part) => {
                const p = record(part);
                return typeof p.text === 'string' ? p.text : '';
              })
            : [];
        })
        .join('');
  }
  const usage = record(root.usage);
  const inputTokens =
    typeof usage.input_tokens === 'number'
      ? usage.input_tokens
      : typeof usage.prompt_tokens === 'number'
        ? usage.prompt_tokens
        : 0;
  const outputTokens =
    typeof usage.output_tokens === 'number'
      ? usage.output_tokens
      : typeof usage.completion_tokens === 'number'
        ? usage.completion_tokens
        : 0;
  const model = typeof root.model === 'string' ? root.model : 'unknown';
  if (target === 'openai-chat')
    return {
      id: typeof root.id === 'string' ? root.id : 'chatcmpl-local',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
      },
    };
  if (target === 'anthropic')
    return {
      id: typeof root.id === 'string' ? root.id : 'msg_local',
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text: content }],
      stop_reason: 'end_turn',
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    };
  return {
    id: typeof root.id === 'string' ? root.id : 'resp_local',
    object: 'response',
    status: 'completed',
    model,
    output_text: content,
    output: [
      {
        id: 'msg_local',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: content, annotations: [] }],
      },
    ],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
}
function eventText(source: Protocol, obj: Record<string, unknown>): string {
  if (source === 'openai-chat') {
    const choice = record(Array.isArray(obj.choices) ? obj.choices[0] : undefined);
    return text(record(choice.delta).content);
  }
  if (source === 'anthropic') return text(record(obj.delta).text);
  return text(obj.delta ?? obj.text);
}
export function translateSseEvent(source: Protocol, target: Protocol, data: string): string {
  if (data.trim() === '[DONE]')
    return target === 'openai-chat'
      ? 'data: [DONE]\n\n'
      : target === 'anthropic'
        ? 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
        : 'event: response.completed\ndata: {"type":"response.completed"}\n\n';
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    return `data: ${data}\n\n`;
  }
  const obj = record(parsed);
  const content = eventText(source, obj);
  const shaped =
    target === 'openai-chat'
      ? { choices: [{ index: 0, delta: { content }, finish_reason: null }] }
      : target === 'anthropic'
        ? { type: 'content_block_delta', delta: { type: 'text_delta', text: content } }
        : { type: 'response.output_text.delta', delta: content };
  return `data: ${JSON.stringify(shaped)}\n\n`;
}
/** Translate complete SSE frames only after their delimiters have arrived. */
export function translateSseStream(source: Protocol, target: Protocol, input: string): string {
  const frames = input.split(/\r?\n\r?\n/);
  const trailing = frames.pop() ?? '';
  let output = '';
  for (const frame of frames) {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (data) output += translateSseEvent(source, target, data);
  }
  if (trailing.trim()) {
    const data = trailing
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (data) output += translateSseEvent(source, target, data);
  }
  return output;
}

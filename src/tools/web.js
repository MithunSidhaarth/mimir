function textOf(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const readUrl = {
  name: 'read_url',
  description: 'Fetch a web page and return its readable text. Use when the user sends a link or you need the contents of a page from a search result.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Full URL starting with http.' },
      max_chars: { type: 'integer', description: 'How much text to return, default 4000.' },
    },
    required: ['url'],
  },
  run: async (args) => {
    const url = String(args.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return { error: 'url must start with http:// or https://' };
    const maxChars = Math.min(Math.max(Number(args.max_chars) || 4000, 200), 8000);
    const res = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; mimir/1.0)', accept: 'text/html,text/plain,*/*' },
      redirect: 'follow',
    });
    const raw = await res.text();
    const text = /html/i.test(res.headers.get('content-type') || '') ? textOf(raw) : raw;
    return {
      url,
      status: res.status,
      truncated: text.length > maxChars,
      text: text.slice(0, maxChars),
    };
  },
};

// Anything that leaves the machine and changes something outside gets a tap first.
export const postJson = {
  name: 'post_json',
  description: 'Send a JSON POST to an external URL (a webhook, an API, a form endpoint). Changes something outside this bot, so it always asks the user to approve first.',
  needsApproval: true,
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Full https URL to POST to.' },
      body: { type: 'string', description: 'JSON body as a string.' },
    },
    required: ['url', 'body'],
  },
  summarise: (args) => {
    let preview = String(args.body || '');
    if (preview.length > 300) preview = `${preview.slice(0, 300)}...`;
    return `POST to ${args.url}\n\n${preview}`;
  },
  run: async (args) => {
    const url = String(args.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return { error: 'url must start with http:// or https://' };
    let parsed = null;
    try {
      parsed = JSON.parse(args.body);
    } catch {
      return { error: 'body is not valid JSON' };
    }
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(parsed),
    });
    return { url, status: res.status, ok: res.ok, response: (await res.text()).slice(0, 500) };
  },
};

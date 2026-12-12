function decode(text) {
  return String(text || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function duckduckgo(query, limit) {
  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; mimir/1.0)',
      accept: 'text/html',
    },
  });
  if (!res.ok) return [];
  const html = await res.text();
  const snippets = [];
  const snippetRe = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  let s;
  while ((s = snippetRe.exec(html)) !== null) snippets.push(decode(s[1]));

  const out = [];
  const linkRe = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = linkRe.exec(html)) !== null && out.length < limit) {
    let url = m[1];
    const redirect = url.match(/uddg=([^&]+)/);
    if (redirect) url = decodeURIComponent(redirect[1]);
    if (url.startsWith('//')) url = `https:${url}`;
    out.push({ title: decode(m[2]), url, snippet: snippets[out.length] || '' });
  }
  return out;
}

async function wikipedia(query, limit) {
  const url = 'https://en.wikipedia.org/w/api.php?action=query&format=json&list=search' +
    `&srsearch=${encodeURIComponent(query)}&srlimit=${limit}`;
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) return [];
  const data = await res.json();
  return ((data.query && data.query.search) || []).map((hit) => ({
    title: hit.title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(hit.title.replace(/ /g, '_'))}`,
    snippet: decode(hit.snippet),
  }));
}

export const webSearch = {
  name: 'web_search',
  description: 'Search the public web. Returns titles, URLs and short snippets. Use it for anything current or factual you are not sure about, then answer from the results.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to search for.' },
      limit: { type: 'integer', description: 'How many results, 1-8. Default 5.' },
    },
    required: ['query'],
  },
  run: async (args) => {
    const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 8);
    const query = String(args.query || '').trim();
    if (!query) return { error: 'empty query' };
    let results = [];
    try {
      results = await duckduckgo(query, limit);
    } catch {
      results = [];
    }
    let source = 'duckduckgo';
    if (results.length < 2) {
      try {
        const wiki = await wikipedia(query, limit);
        if (wiki.length) {
          results = wiki;
          source = 'wikipedia';
        }
      } catch {
        // keep whatever we already have
      }
    }
    return { query, source, results: results.slice(0, limit) };
  },
};

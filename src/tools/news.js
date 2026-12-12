function clean(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export const news = {
  name: 'news',
  description: 'Recent news headlines for a topic, or top India headlines when no topic is given. Sourced from Google News RSS, no API key.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Topic or search phrase, for example "AI internships" or "RBI repo rate".' },
      limit: { type: 'integer', description: 'How many headlines, 1-10. Default 5.' },
    },
  },
  run: async (args) => {
    const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 10);
    const topic = String(args.topic || '').trim();
    const q = topic ? encodeURIComponent(topic) : 'India';
    const url = `https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`;
    const res = await fetch(url, { headers: { 'user-agent': 'mozilla/5.0 (compatible; mimir/1.0)' } });
    if (!res.ok) return { error: `news upstream ${res.status}` };
    const xml = await res.text();
    const items = [];
    const re = /<item>([\s\S]*?)<\/item>/g;
    let m;
    while ((m = re.exec(xml)) !== null && items.length < limit) {
      const block = m[1];
      const title = (block.match(/<title>([\s\S]*?)<\/title>/) || [])[1];
      const link = (block.match(/<link>([\s\S]*?)<\/link>/) || [])[1];
      const date = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1];
      const source = (block.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1];
      if (title) {
        items.push({
          title: clean(title),
          source: clean(source) || null,
          published: clean(date) || null,
          url: clean(link) || null,
        });
      }
    }
    return { topic: topic || 'top stories', count: items.length, items };
  },
};

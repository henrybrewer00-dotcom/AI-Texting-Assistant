async function getHNTop(limit = 10) {
  const ids = await fetch('https://hacker-news.firebaseio.com/v0/topstories.json').then(r => r.json());
  const stories = await Promise.all(
    ids.slice(0, limit).map(id =>
      fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`).then(r => r.json()).catch(() => null)
    )
  );
  return stories.filter(Boolean).map(s => ({
    id: s.id,
    title: s.title,
    url: s.url || `https://news.ycombinator.com/item?id=${s.id}`,
    score: s.score,
    by: s.by,
    descendants: s.descendants || 0,
    hn_url: `https://news.ycombinator.com/item?id=${s.id}`,
  }));
}

async function searchHN(query, limit = 10) {
  const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&hitsPerPage=${limit}&tags=story`;
  const data = await fetch(url).then(r => r.json());
  return (data.hits || []).map(h => ({
    title: h.title,
    url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
    points: h.points,
    by: h.author,
    comments: h.num_comments,
    hn_url: `https://news.ycombinator.com/item?id=${h.objectID}`,
  }));
}

async function getShowHN(limit = 10) {
  const url = `https://hn.algolia.com/api/v1/search_by_date?tags=show_hn&hitsPerPage=${limit}`;
  const data = await fetch(url).then(r => r.json());
  return (data.hits || []).map(h => ({
    title: h.title,
    url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
    points: h.points,
    by: h.author,
    comments: h.num_comments,
    hn_url: `https://news.ycombinator.com/item?id=${h.objectID}`,
    created_at: h.created_at,
  }));
}

async function getProductHuntToday(limit = 10) {
  const xml = await fetch('https://www.producthunt.com/feed', {
    headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/atom+xml,application/xml,*/*' },
  }).then(r => r.text());
  const items = [];
  const entryRe = /<entry>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = entryRe.exec(xml)) !== null && items.length < limit) {
    const block = m[1];
    const title = (block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1] || '';
    const link = (block.match(/<link[^>]+href="([^"]+)"/) || [])[1] || '';
    const summary = (block.match(/<summary[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/summary>/) || [])[1] || '';
    const content = (block.match(/<content[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/content>/) || [])[1] || '';
    const pubDate = (block.match(/<published>([\s\S]*?)<\/published>/) || [])[1] || (block.match(/<updated>([\s\S]*?)<\/updated>/) || [])[1] || '';
    const cleanDesc = (summary || content).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().substring(0, 240);
    items.push({ title: title.trim(), url: link.trim(), description: cleanDesc, pub_date: pubDate });
  }
  return items;
}

async function getGitHubTrending(language = '', since = 'daily', limit = 10) {
  const url = `https://github.com/trending${language ? '/' + encodeURIComponent(language) : ''}?since=${since}`;
  const html = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; PrismBot/1.0)' } }).then(r => r.text());
  const repos = [];
  const blocks = html.split(/<article class="Box-row">/).slice(1);
  for (const b of blocks.slice(0, limit)) {
    const repoMatch = b.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="\/([^"]+?)"[\s\S]*?<\/a>/);
    if (!repoMatch) continue;
    const repo = repoMatch[1].trim();
    const descMatch = b.match(/<p class="col-9[^"]*"[^>]*>([\s\S]*?)<\/p>/);
    const desc = descMatch ? descMatch[1].replace(/\s+/g, ' ').trim() : '';
    const langMatch = b.match(/<span itemprop="programmingLanguage">([^<]+)<\/span>/);
    const lang = langMatch ? langMatch[1].trim() : '';
    const starsMatch = b.match(/\/stargazers"[\s\S]*?>([\d,]+)/);
    const stars = starsMatch ? starsMatch[1].trim() : '?';
    const todayMatch = b.match(/(\d[\d,]*)\s*stars?\s*(today|this week|this month)/i);
    const todayStars = todayMatch ? todayMatch[1] : '';
    repos.push({
      repo,
      url: `https://github.com/${repo}`,
      description: desc,
      language: lang,
      stars,
      today_stars: todayStars,
    });
  }
  return repos;
}

module.exports = { getHNTop, searchHN, getShowHN, getProductHuntToday, getGitHubTrending };

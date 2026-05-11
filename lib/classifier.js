const ACTION_WORDS = /\b(open|run|check|find|search|install|download|create|delete|move|copy|show me|launch|close|kill|restart|update|stop|send|set|look up|browse|go to|navigate|execute|make|build|deploy|push|pull|commit|what's on my|list my|how much|disk space|battery|wifi|volume|google|web search|look online|screenshot)\b/i;

const SEARCH_WORDS = /\b(what is|who is|when is|where is|how to|how do|how does|what are|what was|what were|when did|when was|latest|current|score|weather|news|price|stock|recipe|define|meaning of|tell me about|look up|google|search for|search up|find out|what happened|who won|is it going to rain|forecast|results|standings|schedule|play ?offs|game|match|tournament)\b/i;

function classifyMessage(content) {
  if (content.startsWith('/do ')) return 'action';
  if (SEARCH_WORDS.test(content)) return 'action';
  if (ACTION_WORDS.test(content)) return 'action';
  return 'chat';
}

module.exports = { ACTION_WORDS, SEARCH_WORDS, classifyMessage };

import type { Classification, Label } from './labels.js';

/**
 * Deterministic keyword/regex classifier. It is the Mock LLM (so the demo runs without keys)
 * and the last-resort fallback when a real model's output can't be repaired. Rules run in
 * priority order: opt-outs and auto-replies win over everything, and negative phrasing
 * ("not interested") is checked before positive ("interested").
 */
const RULES: { label: Label; patterns: RegExp[] }[] = [
  {
    label: 'UNSUBSCRIBE',
    patterns: [
      /\bunsubscribe\b/i,
      /\bremove me\b/i,
      /\btake me off\b/i,
      /\bstop (emailing|contacting|sending)\b/i,
      /\b(do not|don'?t) (contact|email) me\b/i,
      /\bopt(ing)? out\b/i,
      /\bno more emails\b/i,
    ],
  },
  {
    label: 'OUT_OF_OFFICE',
    patterns: [
      /\bout of (the )?office\b/i,
      /\bautomatic reply\b/i,
      /\b(on|currently on) (annual |parental |maternity |paternity )?(leave|vacation|holiday)\b/i,
      /\blimited access to (my )?email\b/i,
      /\bi('| a)m (currently )?away\b/i,
    ],
  },
  {
    label: 'WRONG_PERSON',
    patterns: [
      /\bwrong person\b/i,
      /\bnot the (right|best) (person|contact)\b/i,
      /\bno longer (work|with|at)\b/i,
      /\b(left|leaving) the company\b/i,
      /\b(you should|better to|please) (contact|reach out to|talk to|speak with)\b/i,
      /\bnot (my|in my) (area|department|responsibility)\b/i,
      /\bi('m| am) not (responsible|in charge)\b/i,
    ],
  },
  {
    label: 'MEETING_REQUEST',
    patterns: [
      /\b(book|schedule|set up|setup|arrange|grab|find) (a |some )?(call|meeting|time|chat|demo|slot)\b/i,
      /\b(are you|you) (free|available)\b/i,
      /\b(can|could|shall) we (talk|chat|meet|speak|hop on)\b/i,
      /\blet'?s (talk|chat|meet|speak|connect)\b/i,
      /\b(my|send (me )?(your|a)) calendar\b/i,
      /\b(calendly|zoom|google meet|teams) (link|call)?\b/i,
      /\b(how about|what about|works for me on) (mon|tue|wed|thu|fri)\w*/i,
      /\b(on|this|next) (monday|tuesday|wednesday|thursday|friday)\b.*\b(call|chat|talk|meet|\d{1,2}(:\d\d)?\s?(am|pm))/i,
    ],
  },
  {
    label: 'NOT_INTERESTED',
    patterns: [
      /\bnot interested\b/i,
      /\bno,? thank(s| you)\b/i,
      /\bwe('re| are) (all )?(set|good|covered)\b/i,
      /\balready (use|have|work with|using)\b/i,
      /\bnot (a )?(good )?fit\b/i,
      /\b(we'?ll|i'?ll|going to) pass\b/i,
      /\bnot for us\b/i,
      /\bnot looking\b/i,
    ],
  },
  {
    label: 'NOT_NOW',
    patterns: [
      /\bnot (right )?now\b/i,
      /\b(next|following) (quarter|year|month)\b/i,
      /\bmaybe later\b/i,
      /\b(circle|check) back\b/i,
      /\breach (out|back) (again )?(in|after|next)\b/i,
      /\b(bad|wrong) timing\b/i,
      /\b(in|after) (q[1-4]|the new year|the holidays|a few months)\b/i,
      /\brevisit\b/i,
      /\bno budget\b/i,
    ],
  },
  {
    label: 'INTERESTED',
    patterns: [
      /\binterest(ed|ing)\b/i,
      /\bsounds (good|great|promising)\b/i,
      /\btell me more\b/i,
      /\bmore (info|information|details)\b/i,
      /\bsend (me |over )?(more|the|some|a)? ?(details|pricing|deck|case stud(y|ies)|info)\b/i,
      /\b(curious|keen|intrigued)\b/i,
      /\b(love|like|happy) to (learn|hear|see|know) more\b/i,
      /\bhow (much|does (it|this) work)\b/i,
      /\bpricing\b/i,
    ],
  },
];

const SUMMARY: Record<Label, string> = {
  INTERESTED: 'Prospect is interested and wants more information.',
  MEETING_REQUEST: 'Prospect wants to meet or talk.',
  NOT_NOW: 'Prospect says the timing is wrong; follow up later.',
  NOT_INTERESTED: 'Prospect is not interested.',
  UNSUBSCRIBE: 'Prospect asked to stop receiving emails.',
  OUT_OF_OFFICE: 'Automatic out-of-office reply.',
  WRONG_PERSON: 'Prospect says they are not the right contact.',
  OTHER: 'Reply does not fit a standard category.',
};

export function suggestedReplyFor(label: Label, firstName?: string | null): string {
  const hi = `Hi ${firstName?.trim() || 'there'},`;
  switch (label) {
    case 'INTERESTED':
      return `${hi}\n\nGreat to hear! The short version: we help teams like yours get this done in days, not months. Would a 20-minute call this week be useful? I can walk you through it and share pricing.\n\nBest,`;
    case 'MEETING_REQUEST':
      return `${hi}\n\nPerfect, thanks! That time works for me. I'll send a calendar invite shortly; if anything changes, just reply here.\n\nBest,`;
    case 'NOT_NOW':
      return `${hi}\n\nTotally understand. I'll check back in a few months. If anything changes before then, just reply to this email.\n\nBest,`;
    case 'NOT_INTERESTED':
      return `${hi}\n\nThanks for letting me know, I won't follow up further. All the best!\n\nBest,`;
    case 'UNSUBSCRIBE':
      return '';
    case 'OUT_OF_OFFICE':
      return '';
    case 'WRONG_PERSON':
      return `${hi}\n\nThanks for the heads-up! Who would be the best person to talk to about this? I'd appreciate an introduction.\n\nBest,`;
    default:
      return `${hi}\n\nThanks for getting back to me. Happy to help; what would be most useful from my side?\n\nBest,`;
  }
}

export function keywordClassify(text: string, firstName?: string | null): Classification {
  // Ignore the quoted original email so our own wording ("interested?") doesn't count.
  // Mail clients send typographic quotes (let’s, I’m); the rules are written with ASCII ones.
  const own = stripQuoted(text).replace(/[\u2018\u2019\u02BC]/g, "'").replace(/[\u201C\u201D]/g, '"');
  for (const rule of RULES) {
    const hits = rule.patterns.filter((p) => p.test(own)).length;
    if (hits > 0) {
      return {
        label: rule.label,
        confidence: Math.min(0.95, 0.6 + 0.12 * hits),
        summary: SUMMARY[rule.label],
        suggestedReply: suggestedReplyFor(rule.label, firstName),
      };
    }
  }
  return {
    label: 'OTHER',
    confidence: 0.4,
    summary: SUMMARY.OTHER,
    suggestedReply: suggestedReplyFor('OTHER', firstName),
  };
}

/** Drops quoted history ("> ..." lines and everything after "On … wrote:"). */
export function stripQuoted(text: string): string {
  const cut = text.search(/^(on .{3,200}wrote:|-{2,} ?original message ?-{2,}|from: .+)$/im);
  const head = cut >= 0 ? text.slice(0, cut) : text;
  return head
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('>'))
    .join('\n')
    .trim();
}

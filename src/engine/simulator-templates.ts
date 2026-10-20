import type { Label } from '../shared/labels.js';

/**
 * Realistic prospect replies, by the label a careful human would give them. Some are
 * deliberately ambiguous, so the keyword mock is not 100% accurate and the accuracy stats
 * (based on human corrections) mean something.
 */
export const REPLY_TEMPLATES: Record<Exclude<Label, 'OUT_OF_OFFICE'>, string[]> = {
  INTERESTED: [
    'This sounds interesting. Can you send over some more details and pricing?',
    "Hi {sender}, thanks for reaching out. We've been looking at options for this. What does onboarding look like?",
    'Curious how this would work with our current setup. Do you have a case study from a company our size?',
    'Tell me more. How long does it usually take to get started?',
    "Good timing actually, we're reviewing this next month. Could you share a short overview I can pass to my team?",
    'Interesting! What makes you different from the tools we already looked at?',
    'Happy to learn more. Is there a free trial?',
  ],
  MEETING_REQUEST: [
    'Sounds interesting, can we talk Tuesday?',
    'Sure, let’s set up a call. Are you free Thursday at 2pm?',
    'Happy to chat. Send me a calendar link and I’ll grab a slot.',
    'Can we book a 20 minute demo next week? Wednesday morning works best for me.',
    "Let's talk. How about Monday at 11am your time?",
    'Could we hop on a quick Zoom call this Friday?',
  ],
  NOT_NOW: [
    'Not right now, we just signed a contract for this year. Maybe reach out again in Q3.',
    'Bad timing for us, we are in the middle of a reorg. Circle back next quarter?',
    'Interesting, but no budget until the new year. Feel free to check back then.',
    "We're heads down on a launch. Can you follow up in a few months?",
    'Maybe later this year, we have other priorities right now.',
  ],
  NOT_INTERESTED: [
    'Not interested, thanks.',
    'No thanks, we already use a tool for this and we are happy with it.',
    "Thanks, but this isn't a fit for us.",
    "We'll pass, appreciate it.",
    'Not looking for anything like this at the moment. All the best.',
    "No thank you. We're all set.",
  ],
  UNSUBSCRIBE: [
    'Please remove me from your list.',
    'Unsubscribe.',
    'Stop emailing me.',
    'Take me off your mailing list, please.',
    "Please don't contact me again.",
  ],
  WRONG_PERSON: [
    "I'm not the right person for this. You should contact our operations lead, Maria.",
    'I no longer work at this company.',
    'Wrong person, sorry. Try our head of sales.',
    "This isn't my area. Please reach out to procurement.",
  ],
  OTHER: [
    'Who gave you my email?',
    'What is this regarding exactly?',
    'Is this an automated email?',
    'Thanks.',
    'Got it.',
  ],
};

export const OOO_TEMPLATES = [
  'Thank you for your email. I am out of the office with limited access to email and will be back on {date}. For urgent matters please contact office@{domain}.',
  'Hi, I am currently on annual leave and will return on {date}. I will reply when I am back.',
  "I'm away from the office until {date}. Your message has not been forwarded.",
];

/** Weighted share of each label among simulated (non-OOO) human replies. */
export const LABEL_MIX: [Exclude<Label, 'OUT_OF_OFFICE'>, number][] = [
  ['INTERESTED', 26],
  ['MEETING_REQUEST', 18],
  ['NOT_NOW', 15],
  ['NOT_INTERESTED', 20],
  ['UNSUBSCRIBE', 8],
  ['WRONG_PERSON', 7],
  ['OTHER', 6],
];

export const BOUNCE_REASONS = [
  {
    status: '5.1.1',
    diagnostic: '550 5.1.1 The email account that you tried to reach does not exist.',
  },
  {
    status: '5.1.1',
    diagnostic:
      '550 5.1.1 <{email}>: Recipient address rejected: User unknown in virtual mailbox table',
  },
  {
    status: '5.2.1',
    diagnostic: '550 5.2.1 The email account that you tried to reach is disabled.',
  },
  { status: '5.4.1', diagnostic: '550 5.4.1 Recipient address rejected: Access denied' },
];

import { seededRandom } from '../shared/rng.js';

const FIRST = [
  'Ava',
  'Liam',
  'Maya',
  'Noah',
  'Zoe',
  'Ethan',
  'Chloe',
  'Lucas',
  'Priya',
  'Mateo',
  'Hannah',
  'Owen',
  'Isla',
  'Arjun',
  'Grace',
  'Leo',
  'Nora',
  'Kai',
  'Sofia',
  'Daniel',
  'Amara',
  'Felix',
  'Elena',
  'Samuel',
  'Yuki',
  'Omar',
  'Clara',
  'Ben',
  'Layla',
  'Hugo',
  'Ines',
  'Theo',
  'Mia',
  'Rohan',
  'Lena',
  'Jonah',
  'Aisha',
  'Marco',
  'Freya',
  'Diego',
];
const LAST = [
  'Chen',
  'Patel',
  'Novak',
  'Garcia',
  'Okafor',
  'Schmidt',
  'Rossi',
  'Kim',
  'Haddad',
  'Larsen',
  'Moreau',
  'Silva',
  'Walsh',
  'Ivanova',
  'Tanaka',
  'Murphy',
  'Costa',
  'Andersen',
  'Byrne',
  'Fischer',
  'Dubois',
  'Nguyen',
  'Santos',
  'Kowalski',
  'Reyes',
  'Lindqvist',
  'Brennan',
  'Mehta',
  'Okoro',
  'Weber',
];
const PREFIX = [
  'Bright',
  'North',
  'Clear',
  'Swift',
  'Blue',
  'Iron',
  'Green',
  'Silver',
  'Peak',
  'True',
  'Open',
  'Nova',
  'Bold',
  'Lumen',
  'Atlas',
  'Cedar',
  'Harbor',
  'Summit',
  'Vertex',
  'Pine',
];
const SUFFIX = [
  'path',
  'stack',
  'loop',
  'forge',
  'wave',
  'scale',
  'line',
  'beam',
  'grid',
  'craft',
  'leaf',
  'works',
  'point',
  'labs',
  'nest',
  'yard',
];

export interface ListSpec {
  name: string;
  size: number;
  titles: string[];
  industries: string[];
  cities: string[];
  kind: string;
}

export const LISTS: ListSpec[] = [
  {
    name: 'SaaS Founders (US)',
    size: 500,
    titles: ['Founder & CEO', 'Co-founder', 'CEO', 'Head of Revenue', 'VP Sales', 'COO'],
    industries: ['B2B SaaS', 'Fintech', 'HR tech', 'Dev tools', 'Martech'],
    cities: ['Austin', 'Denver', 'Boston', 'Seattle', 'Chicago', 'New York', 'San Diego'],
    kind: 'Analytics',
  },
  {
    name: 'Agency Owners (UK)',
    size: 800,
    titles: ['Managing Director', 'Founder', 'Agency Owner', 'Head of Partnerships', 'Director'],
    industries: ['Performance marketing', 'Web design', 'SEO', 'Branding', 'Paid social'],
    cities: ['London', 'Manchester', 'Bristol', 'Leeds', 'Edinburgh', 'Brighton'],
    kind: 'Digital',
  },
  {
    name: 'E-commerce Ops (EU)',
    size: 700,
    titles: [
      'Head of Operations',
      'E-commerce Manager',
      'Ops Lead',
      'Director of Fulfilment',
      'COO',
    ],
    industries: ['Fashion', 'Home goods', 'Beauty', 'Sporting goods', 'Food & drink'],
    cities: ['Berlin', 'Amsterdam', 'Lisbon', 'Barcelona', 'Copenhagen', 'Dublin', 'Milan'],
    kind: 'Store',
  },
];

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/**
 * A realistic CSV for a list, deterministic per list. About 4% of people have no city (so the
 * draft campaign's `{{city}}` without a fallback blocks launch), ~3% use free-mail addresses,
 * and a handful of rows are broken so the import report has real error rows.
 */
export function buildCsv(spec: ListSpec, listIndex: number): string {
  const rand = seededRandom(`seed-list:${spec.name}`);
  const pick = <T>(a: T[]) => a[Math.floor(rand() * a.length)]!;
  const rows: string[][] = [
    ['Email', 'First Name', 'Last Name', 'Company', 'Title', 'City', 'Industry', 'Employees'],
  ];
  const used = new Set<string>();
  for (let i = 0; rows.length - 1 < spec.size; i++) {
    const first = pick(FIRST);
    const last = pick(LAST);
    const company = `${pick(PREFIX)}${pick(SUFFIX)} ${spec.kind}`;
    const slug = company.split(' ')[0]!.toLowerCase();
    const free = rand() < 0.03;
    const domain = free
      ? 'gmail.com'
      : `${slug}${listIndex > 0 ? `-${['us', 'uk', 'eu'][listIndex]}` : ''}.test`;
    const local = free
      ? `${first}.${last}${Math.floor(rand() * 90 + 10)}`.toLowerCase()
      : rand() < 0.5
        ? first.toLowerCase()
        : `${first[0]}${last}`.toLowerCase();
    const email = `${local}@${domain}`;
    if (used.has(email)) continue;
    used.add(email);
    const city = rand() < 0.04 ? '' : pick(spec.cities);
    rows.push([
      email,
      rand() < 0.03 ? '' : first,
      last,
      company,
      pick(spec.titles),
      city,
      pick(spec.industries),
      String(Math.floor(5 + rand() * 400)),
    ]);
  }
  // Broken rows the importer must reject (with the reason in the import report).
  rows.push(['not-an-email', 'Bad', 'Row', 'Nowhere', '', '', '', '']);
  rows.push([`someone@typo-domain.invalid.test`, 'Typo', 'Domain', 'Nowhere', '', '', '', '']);
  rows.push([rows[1]![0]!, 'Dupe', 'Row', 'Again', '', '', '', '']);
  return rows.map((r) => r.map(csvCell).join(',')).join('\n');
}

export const MAILBOXES = [
  // Completed campaign: business hours in New York, warm (full limits).
  { email: 'alex@growth.example.com', fromName: 'Alex Morgan', group: 'us' },
  { email: 'jordan@growth.example.com', fromName: 'Jordan Lee', group: 'us' },
  { email: 'sam@growth.example.com', fromName: 'Sam Rivera', group: 'us' },
  { email: 'taylor@growth.example.com', fromName: 'Taylor Brooks', group: 'us' },
  { email: 'casey@growth.example.com', fromName: 'Casey Quinn', group: 'us' },
  // Active campaign: always-on windows so the live demo sends at any hour; two still warming up.
  { email: 'ella@partners.example.net', fromName: 'Ella Hughes', group: 'uk' },
  { email: 'oliver@partners.example.net', fromName: 'Oliver Grant', group: 'uk' },
  { email: 'ruby@partners.example.net', fromName: 'Ruby Shaw', group: 'uk' },
  { email: 'harry@partners.example.net', fromName: 'Harry Doyle', group: 'uk', ramp: true },
  { email: 'isla@partners.example.net', fromName: 'Isla Kerr', group: 'uk', ramp: true },
] as const;

export const SIGNATURE = '<p>Best,<br>{{senderName}}</p>';

export const COMPLETED_SEQUENCE = [
  {
    type: 'EMAIL' as const,
    variants: [
      {
        label: 'A',
        weight: 50,
        subject: '{Quick|Short} question about {{company|your team}}',
        body: '<p>{Hi|Hey} {{firstName|there}},</p><p>Most {{industry|SaaS}} teams we talk to lose a few hours a week reconciling pipeline data across tools. We built a lightweight way to fix that, and teams like yours usually see clean revenue reports within a week.</p><p>Worth a 15-minute look? Here is a <a href="https://example.com/revops-demo">2-minute demo</a>.</p>',
      },
      {
        label: 'B',
        weight: 50,
        subject: '{{firstName|Hi}}, idea for {{company|your revenue team}}',
        body: '<p>{Hi|Hello} {{firstName|there}},</p><p>Noticed {{company|your team}} is growing in {{city|your market}}. When teams hit ~{{employees|50}} people, revenue reporting usually starts to break. We help founders get one trustworthy pipeline view without a RevOps hire.</p><p>Open to a quick chat next week?</p>',
      },
    ],
  },
  { type: 'WAIT' as const, waitDays: 3 },
  {
    type: 'EMAIL' as const,
    sameThread: true,
    variants: [
      {
        label: 'A',
        weight: 100,
        subject: '',
        body: '<p>{Hi|Hey} {{firstName|there}}, just bumping this in case it got buried. Happy to send a short case study instead of a call if that is easier.</p>',
      },
    ],
  },
  { type: 'WAIT' as const, waitDays: 4 },
  {
    type: 'EMAIL' as const,
    sameThread: true,
    variants: [
      {
        label: 'A',
        weight: 100,
        subject: '',
        body: '<p>{{firstName|Hi}}, I will stop here. If revenue reporting becomes a priority later this year, reply anytime and I will send over the details.</p>',
      },
    ],
  },
];

export const ACTIVE_SEQUENCE = [
  {
    type: 'EMAIL' as const,
    variants: [
      {
        label: 'A',
        weight: 60,
        subject: 'Partnership idea for {{company|your agency}}',
        body: '<p>Hi {{firstName|there}},</p><p>We work with {{industry|marketing}} agencies in {{city|the UK}} that resell our reporting dashboards to their clients. Partners typically add a new recurring revenue line without extra headcount.</p><p>Would you be open to a {quick|short} call to see if it fits {{company|your agency}}?</p>',
      },
      {
        label: 'B',
        weight: 40,
        subject: '{{firstName|Hi}} — white-label reporting for your clients?',
        body: '<p>{Hi|Hello} {{firstName|there}},</p><p>Do your clients ever ask for live dashboards you have to build by hand? Our partner program gives {{company|agencies}} white-label reporting with a 30% revenue share.</p><p>See how it works: <a href="https://example.net/partners">partner overview</a>.</p>',
      },
    ],
  },
  { type: 'WAIT' as const, waitDays: 2 },
  {
    type: 'EMAIL' as const,
    sameThread: true,
    variants: [
      {
        label: 'A',
        weight: 100,
        subject: '',
        body: '<p>Hi {{firstName|there}}, following up on the partner program. Happy to share what similar agencies earn from it in the first quarter.</p>',
      },
    ],
  },
];

export const DRAFT_SEQUENCE = [
  {
    type: 'EMAIL' as const,
    variants: [
      {
        label: 'A',
        weight: 34,
        subject: 'Holiday peak at {{company|your store}}',
        body: '<p>Hi {{firstName|there}},</p><p>Peak season usually means late shipments and angry tickets for {{industry|e-commerce}} teams. We help ops leads see stock, carrier and returns data in one place before it becomes a problem.</p><p>Worth a look before November?</p>',
      },
      {
        label: 'B',
        weight: 33,
        subject: 'Quick question about fulfilment, {{firstName|there}}',
        body: '<p>{Hi|Hello} {{firstName|there}},</p><p>How is {{company|your team}} planning for the holiday rush this year? We have a 1-page checklist other ops leads in {{city}} found useful. Want me to send it?</p>',
      },
      {
        label: 'C',
        weight: 33,
        subject: 'Returns are eating your margin?',
        body: '<p>Hi {{firstName|there}},</p><p>Returns usually spike 30% after the holidays. We help teams like {{company|yours}} spot the products and carriers behind them.</p>',
      },
    ],
  },
  { type: 'WAIT' as const, waitDays: 3 },
  {
    type: 'EMAIL' as const,
    sameThread: true,
    variants: [
      {
        label: 'A',
        weight: 50,
        subject: '',
        body: '<p>Hi {{firstName|there}}, did the checklist idea land? Happy to send it over.</p>',
      },
      {
        label: 'B',
        weight: 50,
        subject: '',
        body: '<p>{{firstName|Hi}}, one last nudge before peak season kicks off. Reply "send" and I will share the checklist.</p>',
      },
    ],
  },
];

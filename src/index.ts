import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

// --- Configuration from environment ---
const MAIL_COOKIE = process.env.MAIL_COOKIE || ''; // e.g. "PHPSESSID=xxxx"
const IMAGE_COOKIE = process.env.IMAGE_COOKIE || ''; // e.g. "session_id=xxxx"
const MAIL_USER = process.env.MAIL_USER || 'evanchang@88vip.site';

const MAIL_BASE = 'https://mail.88vip.site';

// --- Helper: build SOGo base path ---
function sogoBase(): string {
  return `${MAIL_BASE}/SOGo/so/${MAIL_USER}/Mail/0/folderINBOX`;
}

// --- Helper: make authenticated request to mail server ---
async function mailFetch(
  path: string,
  options: RequestInit = {}
): Promise<Response> {
  const url = `${MAIL_BASE}${path}`;
  const headers: Record<string, string> = {
    Cookie: MAIL_COOKIE,
    Accept: 'application/json, text/plain, */*',
    'Content-Type': 'application/json;charset=UTF-8',
    ...(options.headers as Record<string, string> || {}),
  };
  return fetch(url, { ...options, headers });
}

// --- Helper: parse email list response into readable format ---
interface EmailSummary {
  uid: number;
  subject: string;
  from: { name?: string; email: string };
  to: { name?: string; email: string };
  date: string;
  size: string;
  isRead: number;
  hasAttachment: number;
}

function parseEmailList(data: unknown): EmailSummary[] {
  if (!data || typeof data !== 'object') return [];

  // Response can be { headers: [...] } or just an array
  let rows: unknown[];
  if ('headers' in (data as Record<string, unknown>)) {
    rows = (data as { headers: unknown[] }).headers.slice(1) as unknown[];
  } else if (Array.isArray(data)) {
    rows = data.slice(1) as unknown[];
  } else {
    return [];
  }

  // Column order: To, hasAttachment, isFlagged, Subject, From, isRead, Priority, RelativeDate, Size, Flags, uid, isAnswered, isForwarded
  return rows.map((row) => {
    const r = row as unknown[];
    const toArr = r[0] as { name?: string; email: string }[];
    const fromArr = r[4] as { name?: string; email: string }[];
    return {
      uid: r[10] as number,
      subject: r[3] as string,
      from: fromArr?.[0] || { email: 'unknown' },
      to: toArr?.[0] || { email: 'unknown' },
      date: r[7] as string,
      size: r[8] as string,
      isRead: r[5] as number,
      hasAttachment: r[1] as number,
    };
  });
}

// --- Helper: parse thread structure from uids array ---
interface ThreadNode {
  uid: number;
  level: number;
  first: boolean;
  children: ThreadNode[];
}

function parseThreads(uidsData: unknown[]): ThreadNode[] {
  // uidsData: [["uid", "level", "first"], [972, 0, 1], [967, 1, 0], ...]
  const rows = uidsData.slice(1) as [number, number, number][];
  const threads: ThreadNode[] = [];
  const stack: ThreadNode[] = [];

  for (const [uid, level, first] of rows) {
    const node: ThreadNode = { uid, level, first: first === 1, children: [] };

    if (level === -1) {
      // Standalone email, no thread
      threads.push(node);
    } else if (level === 0 && first) {
      // Root of a new thread
      threads.push(node);
      stack.length = 0;
      stack.push(node);
    } else {
      // Child in current thread — find parent by level
      while (stack.length > 0 && stack[stack.length - 1].level >= level) {
        stack.pop();
      }
      if (stack.length > 0) {
        stack[stack.length - 1].children.push(node);
      } else {
        // Fallback: treat as standalone if no parent found
        threads.push(node);
      }
      stack.push(node);
    }
  }

  return threads;
}

// --- Helper: format threaded email list ---
function formatThreadedList(
  threads: ThreadNode[],
  emailMap: Map<number, EmailSummary>,
  maxThreads: number
): string {
  const lines: string[] = [];
  let threadCount = 0;

  for (const thread of threads) {
    if (threadCount >= maxThreads) break;
    threadCount++;

    // Collect unloaded UIDs in this thread
    const unloadedUids: number[] = [];

    const formatNode = (node: ThreadNode, indent: number): void => {
      const e = emailMap.get(node.uid);
      const prefix = indent === 0 ? '' : '  '.repeat(indent) + '└─ ';
      if (e) {
        const unread = e.isRead ? '' : '[UNREAD] ';
        lines.push(`${prefix}[UID:${e.uid}] ${unread}${e.subject}`);
        lines.push(`${prefix}   From: ${e.from.name || e.from.email} | ${e.date} | ${e.size}`);
        // Continue rendering children
        for (const child of node.children) {
          formatNode(child, indent + 1);
        }
      } else {
        // Not loaded — just collect UID, don't recurse into children display
        unloadedUids.push(node.uid);
        collectUnloadedChildren(node, unloadedUids);
      }
    };

    formatNode(thread, 0);
    const childCount = countDescendants(thread);
    if (childCount > 0) {
      let threadInfo = `   [Thread: ${childCount + 1} messages`;
      if (unloadedUids.length > 0) {
        threadInfo += ` | also: ${unloadedUids.join(', ')}`;
      }
      threadInfo += ']';
      lines.push(threadInfo);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function collectUnloadedChildren(node: ThreadNode, uids: number[]): void {
  for (const child of node.children) {
    uids.push(child.uid);
    collectUnloadedChildren(child, uids);
  }
}

function countDescendants(node: ThreadNode): number {
  let count = node.children.length;
  for (const child of node.children) {
    count += countDescendants(child);
  }
  return count;
}

// --- Create MCP Server ---
const server = new McpServer({
  name: '88vip-mail',
  version: '1.0.0',
});

// Tool 1: List emails (threaded, sorted by arrival desc)
server.tool(
  'list_emails',
  'Get the email list from inbox, sorted by newest first. Returns subject, sender, date, uid for each email. Emails are grouped by thread with nested replies.',
  {
    page: z.number().optional().describe('Page number (not directly used; controls offset via internal logic)'),
  },
  async () => {
    const body = JSON.stringify({ sortingAttributes: { sort: 'arrival', asc: 0, thread: 'true' } });

    const res = await mailFetch(`/SOGo/so/${MAIL_USER}/Mail/0/folderINBOX/view`, {
      method: 'POST',
      body,
    });

    if (!res.ok) {
      return { content: [{ type: 'text' as const, text: `Failed to fetch email list: ${res.status} ${res.statusText}` }] };
    }

    const data = await res.json() as Record<string, unknown>;
    const emails = parseEmailList(data);
    const emailMap = new Map<number, EmailSummary>();
    for (const e of emails) {
      emailMap.set(e.uid, e);
    }

    // Check for thread structure in uids
    const uidsData = data.uids as unknown[] | undefined;
    if (uidsData && Array.isArray(uidsData) && uidsData.length > 1) {
      const threads = parseThreads(uidsData);
      const summary = formatThreadedList(threads, emailMap, 30);
      return {
        content: [{ type: 'text' as const, text: summary || 'No emails found.' }],
      };
    }

    // Fallback: flat list if no thread data
    const summary = emails.slice(0, 30).map((e, i) => (
      `${i + 1}. [UID:${e.uid}] ${e.isRead ? '' : '[UNREAD] '}${e.subject}\n   From: ${e.from.name || e.from.email} | ${e.date} | ${e.size}`
    )).join('\n\n');

    return {
      content: [{ type: 'text' as const, text: summary || 'No emails found.' }],
    };
  }
);

// Tool 2: List sent emails (threaded, sorted by arrival desc)
server.tool(
  'list_sent_emails',
  'Get the list of sent emails, sorted by newest first. Returns recipient, subject, date, uid for each email. Emails are grouped by thread with nested replies.',
  {
    page: z.number().optional().describe('Page number (not directly used; controls offset via internal logic)'),
  },
  async () => {
    const body = JSON.stringify({ sortingAttributes: { sort: 'arrival', asc: 0, thread: 'true' } });

    const res = await mailFetch(`/SOGo/so/${MAIL_USER}/Mail/0/folderSent/view`, {
      method: 'POST',
      body,
    });

    if (!res.ok) {
      return { content: [{ type: 'text' as const, text: `Failed to fetch sent email list: ${res.status} ${res.statusText}` }] };
    }

    const data = await res.json() as Record<string, unknown>;
    const emails = parseEmailList(data);
    const emailMap = new Map<number, EmailSummary>();
    for (const e of emails) {
      emailMap.set(e.uid, e);
    }

    // Check for thread structure in uids
    const uidsData = data.uids as unknown[] | undefined;
    if (uidsData && Array.isArray(uidsData) && uidsData.length > 1) {
      const threads = parseThreads(uidsData);
      const summary = formatThreadedList(threads, emailMap, 30);
      return {
        content: [{ type: 'text' as const, text: `=== Sent Emails ===\n\n${summary || 'No sent emails found.'}` }],
      };
    }

    // Fallback: flat list if no thread data
    const summary = emails.slice(0, 30).map((e, i) => (
      `${i + 1}. [UID:${e.uid}] ${e.subject}\n   To: ${e.to.name || e.to.email} | ${e.date} | ${e.size}`
    )).join('\n\n');

    return {
      content: [{ type: 'text' as const, text: `=== Sent Emails ===\n\n${summary || 'No sent emails found.'}` }],
    };
  }
);

// --- Helper: strip HTML to readable text ---
function stripHtml(html: string): string {
  return html
    // Remove style/script blocks entirely
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    // Replace <br> and block-level closings with newlines
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    // Remove remaining tags
    .replace(/<[^>]*>/g, '')
    // Decode common HTML entities
    .replace(/&nbsp;/g, ' ')
    .replace(/&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#65306;/g, '：')
    // Collapse excessive whitespace but keep newlines
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n/g, '\n\n')
    .trim();
}

// Tool 2: Read a single email by UID
server.tool(
  'read_email',
  'Read the full content of a single email by its UID. Returns subject, from, to, cc, date, and body text.',
  {
    uid: z.number().describe('The UID of the email to read'),
  },
  async ({ uid }) => {
    const res = await mailFetch(`/SOGo/so/${MAIL_USER}/Mail/0/folderINBOX/${uid}/view`, {
      method: 'GET',
    });

    if (!res.ok) {
      return { content: [{ type: 'text' as const, text: `Failed to fetch email ${uid}: ${res.status}` }] };
    }

    const data = await res.json() as Record<string, unknown>;

    // Recursively extract text content from nested multipart structures
    let bodyText = '';

    function extractTextFromParts(node: unknown): void {
      if (!node || typeof node !== 'object') return;
      const n = node as Record<string, unknown>;

      // If this node has content that is a string, it's a leaf part
      if (typeof n.content === 'string' && n.contentType) {
        const ct = n.contentType as string;
        if (ct === 'text/plain' || ct.startsWith('text/plain')) {
          const text = stripHtml(n.content as string);
          if (text && !bodyText) {
            bodyText = text;
          }
        } else if ((ct === 'text/html' || ct.startsWith('text/html')) && !bodyText) {
          bodyText = stripHtml(n.content as string);
        }
        return;
      }

      // If content is an array, recurse into each child
      if (Array.isArray(n.content)) {
        for (const child of n.content) {
          extractTextFromParts(child);
          if (bodyText) return; // stop once we have text/plain
        }
      }
    }

    extractTextFromParts(data.parts);

    const from = data.from as { name?: string; email: string }[] | undefined;
    const to = data.to as { name?: string; email: string }[] | undefined;
    const cc = data.cc as { name?: string; email: string }[] | undefined;

    const result = [
      `Subject: ${data.subject || '(no subject)'}`,
      `Date: ${data.date || 'unknown'}`,
      `From: ${from?.map(f => f.name ? `${f.name} <${f.email}>` : f.email).join(', ') || 'unknown'}`,
      `To: ${to?.map(t => t.name ? `${t.name} <${t.email}>` : t.email).join(', ') || 'unknown'}`,
      cc?.length ? `CC: ${cc.map(c => c.name ? `${c.name} <${c.email}>` : c.email).join(', ')}` : null,
      '',
      bodyText || '(empty body)',
    ].filter(Boolean).join('\n');

    return { content: [{ type: 'text' as const, text: result }] };
  }
);

// Tool 3: Fetch more email headers by UIDs (for pagination / thread expansion)
server.tool(
  'fetch_email_headers',
  'Fetch email headers for specific UIDs. Useful for loading more emails beyond the initial list.',
  {
    uids: z.array(z.number()).describe('Array of email UIDs to fetch headers for'),
  },
  async ({ uids }) => {
    const res = await mailFetch(`/SOGo/so/${MAIL_USER}/Mail/0/folderINBOX/headers`, {
      method: 'POST',
      body: JSON.stringify({ uids }),
    });

    if (!res.ok) {
      return { content: [{ type: 'text' as const, text: `Failed to fetch headers: ${res.status}` }] };
    }

    const data = await res.json();
    const emails = parseEmailList(data);

    const summary = emails.map((e, i) => (
      `${i + 1}. [UID:${e.uid}] ${e.isRead ? '' : '[UNREAD] '}${e.subject}\n   From: ${e.from.name || e.from.email} | ${e.date} | ${e.size}`
    )).join('\n\n');

    return { content: [{ type: 'text' as const, text: summary || 'No emails found.' }] };
  }
);

// Tool 4: Search emails by keyword with configurable search scope
server.tool(
  'search_emails',
  'Search emails in inbox by keyword. Supports multiple search scopes: "subject_from" (default, searches subject and sender), "body" (full-text search in email body), "to_cc" (searches recipient and CC fields). All use OR matching.',
  {
    keyword: z.string().describe('The search keyword'),
    scope: z.enum(['subject_from', 'body', 'to_cc']).optional().describe(
      'Search scope: "subject_from" (default) searches subject+sender, "body" searches email body content, "to_cc" searches To and CC fields'
    ),
  },
  async ({ keyword, scope }) => {
    const searchScope = scope || 'subject_from';

    let filters: { searchBy: string; searchInput: string }[];
    switch (searchScope) {
      case 'body':
        filters = [{ searchBy: 'body', searchInput: keyword }];
        break;
      case 'to_cc':
        filters = [
          { searchBy: 'to', searchInput: keyword },
          { searchBy: 'cc', searchInput: keyword },
        ];
        break;
      case 'subject_from':
      default:
        filters = [
          { searchBy: 'subject', searchInput: keyword },
          { searchBy: 'from', searchInput: keyword },
        ];
        break;
    }

    const body = JSON.stringify({
      sortingAttributes: { sort: 'arrival', asc: 0, match: 'OR' },
      filters,
    });

    const res = await mailFetch(`/SOGo/so/${MAIL_USER}/Mail/0/folderINBOX/view`, {
      method: 'POST',
      body,
    });

    if (!res.ok) {
      return { content: [{ type: 'text' as const, text: `Search failed: ${res.status} ${res.statusText}` }] };
    }

    const data = await res.json();
    const emails = parseEmailList(data);

    if (emails.length === 0) {
      return { content: [{ type: 'text' as const, text: `No emails found matching "${keyword}" (scope: ${searchScope}).` }] };
    }

    const summary = emails.map((e, i) => (
      `${i + 1}. [UID:${e.uid}] ${e.isRead ? '' : '[UNREAD] '}${e.subject}\n   From: ${e.from.name || e.from.email} | ${e.date} | ${e.size}`
    )).join('\n\n');

    return { content: [{ type: 'text' as const, text: `Found ${emails.length} result(s) for "${keyword}" (scope: ${searchScope}):\n\n${summary}` }] };
  }
);

// Tool 5: Fetch image from s.utui.cc (returns base64 image)
server.tool(
  'fetch_image',
  'Fetch an image from a URL (typically s.utui.cc links found in emails). Returns the image as base64 data that can be viewed directly.',
  {
    url: z.string().describe('The full image URL, e.g. https://s.utui.cc/u/2026/07/25/5nBQ3IIj'),
  },
  async ({ url }) => {
    try {
      const parsedUrl = new URL(url);
      const headers: Record<string, string> = {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
      };

      // Apply image cookie for s.utui.cc domain
      if (parsedUrl.hostname === 's.utui.cc' || parsedUrl.hostname.endsWith('.utui.cc')) {
        headers.Cookie = IMAGE_COOKIE;
      } else {
        // For other domains, try mail cookie as fallback
        headers.Cookie = MAIL_COOKIE;
      }

      const res = await fetch(url, { headers, redirect: 'follow' });

      if (!res.ok) {
        return { content: [{ type: 'text' as const, text: `Failed to fetch image: ${res.status} ${res.statusText}` }] };
      }

      const contentType = res.headers.get('content-type') || 'image/jpeg';

      // Check if it's actually an image
      if (!contentType.startsWith('image/')) {
        const text = await res.text();
        return { content: [{ type: 'text' as const, text: `URL returned non-image content (${contentType}):\n${text.slice(0, 500)}` }] };
      }

      const buffer = await res.arrayBuffer();
      const base64 = Buffer.from(buffer).toString('base64');

      return {
        content: [{
          type: 'image' as const,
          data: base64,
          mimeType: contentType,
        }],
      };
    } catch (err) {
      return { content: [{ type: 'text' as const, text: `Error fetching image: ${err instanceof Error ? err.message : String(err)}` }] };
    }
  }
);

// --- Start server ---
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('Server failed to start:', err);
  process.exit(1);
});

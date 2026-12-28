import { tool } from "ai";
import { z } from "zod";
import { addFilter } from "@/lib/plugins/hooks";
import type { PluginUserSecretForm, StrangerAgentsPlugin } from "@/lib/plugins/types";
import { getUserPluginSecret } from "@/lib/secrets";
import { workspacePluginAllows, type WorkspacePolicyContext } from "@/lib/workspaces";

type TrelloCredentials = {
  apiKey: string;
  token: string;
};

type TrelloToolContext = {
  userId?: number;
};

const CREDENTIALS_ERROR = "Trello credentials are not configured for your account. Add your Trello credentials in Settings.";
const TRELLO_BASE_URL = "https://api.trello.com/1";
const TRELLO_TOOL_NAMES = [
  "getTrelloBoard",
  "findTrelloCard",
  "getTrelloCard",
  "createTrelloCard",
  "addTrelloComment",
  "moveTrelloCard",
  "attachToTrelloCard",
];

const TRELLO_PROMPT = `## Trello Tools

You can use Trello tools for the user's own Trello account after they add credentials in Settings:
- **getTrelloBoard** reads lists and cards for a board.
- **findTrelloCard** searches cards on a board.
- **getTrelloCard** reads a card with comments, attachments, and checklists.
- **createTrelloCard**, **addTrelloComment**, **moveTrelloCard**, and **attachToTrelloCard** modify cards.

Use a boardId supplied by the user or the configured default board when available. If credentials are missing, tell the user to add Trello credentials in Settings.`;

function getCredentials(userId?: number): TrelloCredentials | null {
  if (!userId) return null;
  const secret = getUserPluginSecret<TrelloCredentials>(userId, "trello", "credentials");
  if (!secret?.value.apiKey || !secret.value.token) return null;
  return secret.value;
}

function defaultBoardId(boardId?: string | null): string | null {
  return boardId?.trim() || process.env.TRELLO_DEFAULT_BOARD_ID?.trim() || null;
}

const FULL_BOARD_ID_RE = /^[0-9a-f]{24}$/i;

function boardIdFromInput(input: string): string {
  try {
    const url = new URL(input);
    const match = url.pathname.match(/\/b\/([^/]+)/);
    if (match) return match[1];
  } catch {}
  return input;
}

/** /search idBoards silently matches nothing for short board ids — resolve to the full 24-char id. */
async function resolveBoardId(
  credentials: TrelloCredentials,
  boardId?: string | null,
): Promise<{ boardId?: string; error?: string }> {
  const raw = boardIdFromInput(defaultBoardId(boardId) ?? "");
  if (!raw) return { error: "Provide boardId or set TRELLO_DEFAULT_BOARD_ID." };
  if (FULL_BOARD_ID_RE.test(raw)) return { boardId: raw };
  const { data, error } = await trelloRequest<{ id: string }>(
    credentials,
    `/boards/${encodeURIComponent(raw)}`,
    { query: { fields: "id" } },
  );
  if (error) return { error };
  if (!data?.id) return { error: `Could not resolve Trello board "${raw}".` };
  return { boardId: data.id };
}

function cardIdFromInput(input: string): string {
  try {
    const url = new URL(input);
    const match = url.pathname.match(/\/c\/([^/]+)/);
    if (match) return match[1];
  } catch {}
  return input;
}

async function trelloRequest<T>(
  credentials: TrelloCredentials,
  path: string,
  options: {
    method?: "GET" | "POST" | "PUT" | "DELETE";
    query?: Record<string, string | number | boolean | null | undefined>;
  } = {},
): Promise<{ data?: T; error?: string }> {
  const url = new URL(`${TRELLO_BASE_URL}${path}`);
  url.searchParams.set("key", credentials.apiKey);
  url.searchParams.set("token", credentials.token);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const res = await fetch(url, { method: options.method ?? "GET" });
  const text = await res.text();
  if (!res.ok) {
    return { error: `Trello API error ${res.status}: ${text || res.statusText}` };
  }
  if (!text) return { data: undefined as T };
  try {
    return { data: JSON.parse(text) as T };
  } catch {
    return { data: text as T };
  }
}

async function attachTextFile(
  credentials: TrelloCredentials,
  cardId: string,
  text: string,
  name: string,
): Promise<{ data?: Record<string, unknown>; error?: string }> {
  const url = new URL(`${TRELLO_BASE_URL}/cards/${encodeURIComponent(cardId)}/attachments`);
  url.searchParams.set("key", credentials.apiKey);
  url.searchParams.set("token", credentials.token);
  const form = new FormData();
  form.append("file", new Blob([text], { type: "text/plain" }), name);

  const res = await fetch(url, { method: "POST", body: form });
  const body = await res.text();
  if (!res.ok) {
    return { error: `Trello API error ${res.status}: ${body || res.statusText}` };
  }
  try {
    return { data: JSON.parse(body) as Record<string, unknown> };
  } catch {
    return { data: { content: body } };
  }
}

async function resolveCardId(
  credentials: TrelloCredentials,
  input: { cardId?: string; cardName?: string; boardId?: string },
): Promise<{ cardId?: string; error?: string }> {
  if (input.cardId) return { cardId: cardIdFromInput(input.cardId) };
  if (!input.cardName) return { error: "Provide cardId or cardName." };
  const board = await resolveBoardId(credentials, input.boardId);
  if (board.error || !board.boardId) return { error: board.error ?? "Could not resolve Trello board." };
  const found = await searchCards(credentials, input.cardName, board.boardId);
  if (found.error) return { error: found.error };
  const card = found.cards?.[0];
  if (!card) return { error: `No Trello card found for "${input.cardName}".` };
  return { cardId: String(card.id) };
}

async function resolveListId(
  credentials: TrelloCredentials,
  input: { listId?: string; listName?: string; boardId?: string },
): Promise<{ listId?: string; error?: string }> {
  if (input.listId) return { listId: input.listId };
  if (!input.listName) return { error: "Provide listId or listName." };
  const board = await resolveBoardId(credentials, input.boardId);
  if (board.error || !board.boardId) return { error: board.error ?? "Could not resolve Trello board." };
  const { data, error } = await trelloRequest<Array<{ id: string; name: string; closed: boolean }>>(
    credentials,
    `/boards/${encodeURIComponent(board.boardId)}/lists`,
    { query: { fields: "name,closed" } },
  );
  if (error) return { error };
  const list = (data ?? []).find((item) => item.name.toLowerCase() === input.listName?.toLowerCase());
  if (!list) return { error: `No Trello list named "${input.listName}" found on board ${board.boardId}.` };
  return { listId: list.id };
}

async function searchCards(credentials: TrelloCredentials, query: string, boardId: string) {
  const { data, error } = await trelloRequest<{ cards?: Array<Record<string, unknown>> }>(
    credentials,
    "/search",
    {
      query: {
        query,
        idBoards: boardId,
        modelTypes: "cards",
        card_fields: "id,name,desc,idBoard,idList,closed,due,dateLastActivity,shortUrl,url,labels",
        cards_limit: 10,
      },
    },
  );
  return { cards: data?.cards ?? [], error };
}

function createTrelloTools(context: TrelloToolContext) {
  return {
    getTrelloBoard: tool({
      description: "Get Trello board lists and cards. Provide boardId, or rely on TRELLO_DEFAULT_BOARD_ID if configured.",
      inputSchema: z.object({
        boardId: z.string().optional().describe("Trello board ID. Optional when TRELLO_DEFAULT_BOARD_ID is set."),
        listName: z.string().optional().describe("Optional exact list name to filter cards."),
      }),
      execute: async ({ boardId, listName }: { boardId?: string; listName?: string }) => {
        const credentials = getCredentials(context.userId);
        if (!credentials) return { error: CREDENTIALS_ERROR };
        const board = await resolveBoardId(credentials, boardId);
        if (board.error || !board.boardId) return { error: board.error ?? "Could not resolve Trello board." };
        const resolvedBoardId = board.boardId;

        const [listsResult, cardsResult] = await Promise.all([
          trelloRequest<Array<Record<string, unknown>>>(credentials, `/boards/${encodeURIComponent(resolvedBoardId)}/lists`, {
            query: { fields: "id,name,closed,pos" },
          }),
          trelloRequest<Array<Record<string, unknown>>>(credentials, `/boards/${encodeURIComponent(resolvedBoardId)}/cards`, {
            query: { fields: "id,name,desc,idList,closed,due,dateLastActivity,shortUrl,url,labels" },
          }),
        ]);
        if (listsResult.error) return { error: listsResult.error };
        if (cardsResult.error) return { error: cardsResult.error };

        const lists = (listsResult.data ?? []).filter((list) =>
          listName ? String(list.name).toLowerCase() === listName.toLowerCase() : true,
        );
        const listIds = new Set(lists.map((list) => String(list.id)));
        const cards = (cardsResult.data ?? []).filter((card) => listIds.has(String(card.idList)));
        return { boardId: resolvedBoardId, lists, cards };
      },
    }),

    findTrelloCard: tool({
      description: "Search for Trello cards by text on a board.",
      inputSchema: z.object({
        query: z.string().describe("Search query or card name."),
        boardId: z.string().optional().describe("Trello board ID. Optional when TRELLO_DEFAULT_BOARD_ID is set."),
      }),
      execute: async ({ query, boardId }: { query: string; boardId?: string }) => {
        const credentials = getCredentials(context.userId);
        if (!credentials) return { error: CREDENTIALS_ERROR };
        const board = await resolveBoardId(credentials, boardId);
        if (board.error || !board.boardId) return { error: board.error ?? "Could not resolve Trello board." };
        const { cards, error } = await searchCards(credentials, query, board.boardId);
        if (error) return { error };
        return { boardId: board.boardId, cards };
      },
    }),

    getTrelloCard: tool({
      description: "Get a Trello card with comments, attachments, and checklists.",
      inputSchema: z.object({
        cardId: z.string().describe("Trello card ID, short link, or card URL."),
      }),
      execute: async ({ cardId }: { cardId: string }) => {
        const credentials = getCredentials(context.userId);
        if (!credentials) return { error: CREDENTIALS_ERROR };
        const id = encodeURIComponent(cardIdFromInput(cardId));
        const [card, comments, attachments, checklists] = await Promise.all([
          trelloRequest<Record<string, unknown>>(credentials, `/cards/${id}`, {
            query: { fields: "all" },
          }),
          trelloRequest<Array<Record<string, unknown>>>(credentials, `/cards/${id}/actions`, {
            query: { filter: "commentCard", fields: "data,date,idMemberCreator,type" },
          }),
          trelloRequest<Array<Record<string, unknown>>>(credentials, `/cards/${id}/attachments`),
          trelloRequest<Array<Record<string, unknown>>>(credentials, `/cards/${id}/checklists`),
        ]);
        for (const result of [card, comments, attachments, checklists]) {
          if (result.error) return { error: result.error };
        }
        return { card: card.data, comments: comments.data ?? [], attachments: attachments.data ?? [], checklists: checklists.data ?? [] };
      },
    }),

    createTrelloCard: tool({
      description: "Create a Trello card in a list. Provide listId, or listName plus boardId/default board.",
      inputSchema: z.object({
        boardId: z.string().optional().describe("Trello board ID used when resolving listName."),
        listId: z.string().optional().describe("Target Trello list ID."),
        listName: z.string().optional().describe("Target list name when listId is not known."),
        name: z.string().describe("Card title."),
        description: z.string().optional().describe("Card description in markdown."),
      }),
      execute: async (input: { boardId?: string; listId?: string; listName?: string; name: string; description?: string }) => {
        const credentials = getCredentials(context.userId);
        if (!credentials) return { error: CREDENTIALS_ERROR };
        const list = await resolveListId(credentials, input);
        if (list.error || !list.listId) return { error: list.error ?? "Could not resolve Trello list." };
        const { data, error } = await trelloRequest<Record<string, unknown>>(credentials, "/cards", {
          method: "POST",
          query: { idList: list.listId, name: input.name, desc: input.description },
        });
        if (error) return { error };
        return { card: data };
      },
    }),

    addTrelloComment: tool({
      description: "Add a comment to a Trello card. Provide cardId, or cardName plus boardId/default board.",
      inputSchema: z.object({
        boardId: z.string().optional().describe("Trello board ID used when resolving cardName."),
        cardId: z.string().optional().describe("Trello card ID, short link, or card URL."),
        cardName: z.string().optional().describe("Card name to search when cardId is not known."),
        comment: z.string().describe("Comment text."),
      }),
      execute: async (input: { boardId?: string; cardId?: string; cardName?: string; comment: string }) => {
        const credentials = getCredentials(context.userId);
        if (!credentials) return { error: CREDENTIALS_ERROR };
        const card = await resolveCardId(credentials, input);
        if (card.error || !card.cardId) return { error: card.error ?? "Could not resolve Trello card." };
        const { data, error } = await trelloRequest<Record<string, unknown>>(
          credentials,
          `/cards/${encodeURIComponent(card.cardId)}/actions/comments`,
          { method: "POST", query: { text: input.comment } },
        );
        if (error) return { error };
        return { comment: data };
      },
    }),

    moveTrelloCard: tool({
      description: "Move a Trello card to another list. Provide cardId or cardName, and listId or listName.",
      inputSchema: z.object({
        boardId: z.string().optional().describe("Trello board ID used when resolving names."),
        cardId: z.string().optional().describe("Trello card ID, short link, or card URL."),
        cardName: z.string().optional().describe("Card name to search when cardId is not known."),
        listId: z.string().optional().describe("Target Trello list ID."),
        listName: z.string().optional().describe("Target list name when listId is not known."),
      }),
      execute: async (input: { boardId?: string; cardId?: string; cardName?: string; listId?: string; listName?: string }) => {
        const credentials = getCredentials(context.userId);
        if (!credentials) return { error: CREDENTIALS_ERROR };
        const [card, list] = await Promise.all([
          resolveCardId(credentials, input),
          resolveListId(credentials, input),
        ]);
        if (card.error || !card.cardId) return { error: card.error ?? "Could not resolve Trello card." };
        if (list.error || !list.listId) return { error: list.error ?? "Could not resolve Trello list." };
        const { data, error } = await trelloRequest<Record<string, unknown>>(
          credentials,
          `/cards/${encodeURIComponent(card.cardId)}`,
          { method: "PUT", query: { idList: list.listId } },
        );
        if (error) return { error };
        return { card: data };
      },
    }),

    attachToTrelloCard: tool({
      description: "Attach a URL or text content to a Trello card. Provide cardId, or cardName plus boardId/default board.",
      inputSchema: z.object({
        boardId: z.string().optional().describe("Trello board ID used when resolving cardName."),
        cardId: z.string().optional().describe("Trello card ID, short link, or card URL."),
        cardName: z.string().optional().describe("Card name to search when cardId is not known."),
        url: z.string().optional().describe("URL to attach."),
        text: z.string().optional().describe("Text content to attach as a text file."),
        name: z.string().optional().describe("Attachment display name."),
      }),
      execute: async (input: { boardId?: string; cardId?: string; cardName?: string; url?: string; text?: string; name?: string }) => {
        const credentials = getCredentials(context.userId);
        if (!credentials) return { error: CREDENTIALS_ERROR };
        const card = await resolveCardId(credentials, input);
        if (card.error || !card.cardId) return { error: card.error ?? "Could not resolve Trello card." };
        if (input.text && !input.url) {
          const { data, error } = await attachTextFile(credentials, card.cardId, input.text, input.name || "attachment.txt");
          if (error) return { error };
          return { attachment: data };
        }
        if (!input.url) return { error: "Provide url or text." };
        const { data, error } = await trelloRequest<Record<string, unknown>>(
          credentials,
          `/cards/${encodeURIComponent(card.cardId)}/attachments`,
          {
            method: "POST",
            query: { url: input.url, name: input.name },
          },
        );
        if (error) return { error };
        return { attachment: data };
      },
    }),
  };
}

function allowsTrelloTools(policy: WorkspacePolicyContext["workspacePolicy"]): boolean {
  return (
    workspacePluginAllows(policy, "trello", "tools", "trello") ||
    TRELLO_TOOL_NAMES.some((name) => workspacePluginAllows(policy, "trello", "tools", name))
  );
}

// Trello ids and short links (cards, boards, lists, checklists, attachments).
const ID = "[A-Za-z0-9]{8,24}";
// What a session may do as the person: read boards/lists/cards, add to cards, tick checklist items, and set custom field values. No deletes.
const SESSION_RULES: Array<[string, RegExp]> = [
  ["GET", new RegExp(`^members/me(/boards)?$`)],
  ["GET", /^search$/],
  ["GET", new RegExp(`^boards/${ID}(/(lists|labels|customFields))?$`)],
  ["GET", new RegExp(`^lists/${ID}(/cards)?$`)],
  ["GET", new RegExp(`^cards/${ID}(/(actions|attachments|checklists))?$`)],
  ["GET", new RegExp(`^cards/${ID}/attachments/${ID}/download/[A-Za-z0-9._-]{1,200}$`)],
  ["POST", /^cards$/],
  ["POST", new RegExp(`^cards/${ID}/(actions/comments|attachments|checklists|idLabels)$`)],
  ["POST", new RegExp(`^checklists/${ID}/checkItems$`)],
  ["PUT", new RegExp(`^cards/${ID}$`)],
];
const CHECK_ITEM = new RegExp(`^cards/${ID}/checkItem/${ID}$`);

// A checklist item update that sets only `state` (query or body): no rename, reorder or move.
function isCheckItemStateOnly(req: { search: string; contentType?: string | null; body?: Buffer | null }): boolean {
  const params: Array<[string, unknown]> = [...new URLSearchParams(req.search)];
  const raw = req.body?.toString("utf8").trim() ?? "";
  if (raw) {
    const type = (req.contentType ?? "").split(";")[0].trim().toLowerCase();
    if (type === "application/json") {
      let json: unknown;
      try { json = JSON.parse(raw); } catch { return false; }
      if (!json || typeof json !== "object" || Array.isArray(json)) return false;
      params.push(...Object.entries(json));
    } else if (type === "application/x-www-form-urlencoded") {
      params.push(...new URLSearchParams(raw));
    } else {
      return false;
    }
  }
  return params.length === 1 && params[0][0] === "state" && (params[0][1] === "complete" || params[0][1] === "incomplete");
}

const CUSTOM_FIELD_ITEM = new RegExp(`^cards/${ID}/customField/${ID}/item$`);
const CUSTOM_FIELD_VALUE_TYPES = ["text", "number", "date", "checked"];

// A custom field update that sets one value on a card (JSON body only): no clearing, no other keys.
function isCustomFieldValueOnly(req: { search: string; contentType?: string | null; body?: Buffer | null }): boolean {
  if (req.search.replace(/^\?/, "")) return false;
  if ((req.contentType ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return false;
  const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  let json: unknown;
  try { json = JSON.parse(req.body?.toString("utf8") ?? ""); } catch { return false; }
  if (!isRecord(json) || Object.keys(json).length !== 1) return false;
  // Dropdown fields are set by option id.
  if (typeof json.idValue === "string") return new RegExp(`^${ID}$`).test(json.idValue);
  if (!isRecord(json.value)) return false;
  const entries = Object.entries(json.value);
  return entries.length === 1 && CUSTOM_FIELD_VALUE_TYPES.includes(entries[0][0]) && typeof entries[0][1] === "string" && entries[0][1].trim() !== "";
}

/** Null lets a session's Trello call through; otherwise why it's refused. */
export function checkTrelloSessionRequest(req: { method: string; path: string; search: string; contentType?: string | null; body?: Buffer | null }): string | null {
  // Credentials come only from the person's saved values, never the request.
  if (/(^|[?&])(key|token)=/i.test(req.search.replace(/^\?/, ""))) return "Don't send a Trello key or token: the session proxy adds yours.";
  if (SESSION_RULES.some(([m, re]) => m === req.method && re.test(req.path))) return null;
  if (req.method === "PUT" && CHECK_ITEM.test(req.path)) {
    if (isCheckItemStateOnly(req)) return null;
    return "From a session a checklist item can only be ticked or unticked: send just state=complete or state=incomplete.";
  }
  if (req.method === "PUT" && CUSTOM_FIELD_ITEM.test(req.path)) {
    if (isCustomFieldValueOnly(req)) return null;
    return "From a session a custom field can only be given a value: send a JSON body with just value (text, number, date or checked) or idValue.";
  }
  return "That Trello call isn't allowed from a session (reading boards, lists and cards, adding to cards, ticking checklist items, and setting custom field values are).";
}

// Settings > General form; stores { apiKey, token } as the "credentials" secret.
const TRELLO_SECRET_FORM: PluginUserSecretForm = {
  plugin: "trello",
  label: "Trello credentials",
  description: "Store your Trello API key and token for Trello tools and your sessions' Trello scripts.",
  helpUrl: "https://trello.com/power-ups/admin",
  helpLabel: "Get them from Trello Power-Ups",
  fields: [
    { key: "apiKey", label: "API key" },
    { key: "token", label: "Token" },
  ],
  session: {
    upstream: TRELLO_BASE_URL,
    headers: (values) => ({ authorization: `OAuth oauth_consumer_key="${values.apiKey}", oauth_token="${values.token}"` }),
    check: (req) => checkTrelloSessionRequest(req),
    maxBodyBytes: 25 * 1024 * 1024,
  },
};

const trelloPlugin: StrangerAgentsPlugin = {
  name: "trello",
  label: "Trello",
  description: "Per-user Trello board and card tools",

  register() {
    addFilter("settings:userSecrets", (forms: PluginUserSecretForm[]) => [...forms, TRELLO_SECRET_FORM]);

    addFilter("tools:register", (tools: Record<string, unknown>, context?: WorkspacePolicyContext) => {
      if (!allowsTrelloTools(context?.workspacePolicy)) return tools;
      return { ...tools, ...createTrelloTools({ userId: context?.user?.userId }) };
    });

    addFilter("system:promptSections", (sections: unknown[], context?: WorkspacePolicyContext) => {
      if (!workspacePluginAllows(context?.workspacePolicy, "trello", "context", "trello-tools")) return sections;
      return [...sections, { id: "trello-tools", plugin: "trello", content: TRELLO_PROMPT }];
    });
  },
};

export default trelloPlugin;

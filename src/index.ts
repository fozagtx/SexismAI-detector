import { Devvit, SettingScope } from "@devvit/public-api";
import type { Form, MenuItemOnPressEvent } from "@devvit/public-api";

type TargetKind = "comment" | "post";
type ActionMode = "monitor" | "remove";
type DecisionAction = "remove" | "lock" | "approve" | "ignore";
type CommentId = `t1_${string}`;
type PostId = `t3_${string}`;
type SubredditId = `t5_${string}`;
type ModeratableId = CommentId | PostId;

type ModerationTarget = {
  authorName?: string;
  id: ModeratableId;
  kind: TargetKind;
  text: string;
};

type ModerationResult = {
  flagged: boolean;
  verdict: "flagged" | "clear";
  score: number;
  sexismScore: number;
  toxicityScore: number;
  categories: string[];
  reason: string;
  provider: "gemini";
};

type ModerationRecord = ModerationResult & {
  id: string;
  kind: TargetKind;
  targetId: ModeratableId;
  authorName: string;
  source: "trigger" | "manual";
  action: ActionMode | DecisionAction;
  createdAt: string;
  excerpt: string;
};

type ModerationDecisionForm = {
  action?: unknown;
  kind?: unknown;
  note?: unknown;
  targetId?: unknown;
};

type ModerationDecisionFormData = {
  kind: TargetKind;
  reason: string;
  recommendedAction: DecisionAction;
  targetId: ModeratableId;
};

type AppSettings = {
  actionMode: ActionMode;
  sexismThreshold: number;
  toxicityThreshold: number;
  notifyAuthor: boolean;
  removalMessage: string;
  geminiApiKey?: string;
  geminiModel: string;
};

type GeminiGenerateContentResponse = {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
      }>;
    };
  }>;
  promptFeedback?: {
    blockReason?: string;
  };
};

type GeminiModerationPayload = {
  sexismScore?: unknown;
  toxicityScore?: unknown;
  categories?: unknown;
  reason?: unknown;
};

type GeminiGenerateContentBody = {
  contents: Array<{
    parts: Array<{
      text?: string;
    }>;
  }>;
  generationConfig: Record<string, unknown>;
  safetySettings: Array<Record<string, string>>;
  systemInstruction: {
    parts: Array<{
      text: string;
    }>;
  };
};

const RECENT_SCANS_KEY = "sexismai:recent-scans";
const GEMINI_FETCH_COOLDOWN_KEY = "sexismai:gemini-fetch-cooldown-until";
const GEMINI_FETCH_COOLDOWN_MS = 60_000;
const MAX_SCAN_TEXT_LENGTH = 4000;
const SCAN_CACHE_MAX_AGE_MS = 10 * 60_000;
const GEMINI_DEFAULT_MODEL = "gemini-3.1-flash-lite";
const DEFAULT_REMOVAL_MESSAGE =
  "Your content was removed by SexismAi because it may contain sexist, hateful, or harassing language. Please review the community rules before participating again.";

Devvit.configure({
  http: { domains: ["generativelanguage.googleapis.com"] },
  redditAPI: true,
  redis: true,
});

Devvit.addSettings([
  {
    type: "string",
    name: "geminiApiKey",
    label: "Gemini API Key",
    scope: SettingScope.App,
    isSecret: true,
  },
  {
    type: "string",
    name: "geminiModel",
    label: "Gemini model",
    scope: SettingScope.Installation,
    defaultValue: GEMINI_DEFAULT_MODEL,
  },
  {
    type: "select",
    name: "actionMode",
    label: "Automatic action",
    scope: SettingScope.Installation,
    options: [
      { label: "Monitor only", value: "monitor" },
      { label: "Remove flagged content", value: "remove" },
    ],
    defaultValue: ["monitor"],
  },
  {
    type: "number",
    name: "sexismThreshold",
    label: "Sexism score threshold",
    scope: SettingScope.Installation,
    defaultValue: 0.72,
  },
  {
    type: "number",
    name: "toxicityThreshold",
    label: "Toxicity score threshold",
    scope: SettingScope.Installation,
    defaultValue: 0.85,
  },
  {
    type: "boolean",
    name: "notifyAuthor",
    label: "Reply with removal education message",
    scope: SettingScope.Installation,
    defaultValue: false,
  },
  {
    type: "string",
    name: "removalMessage",
    label: "Removal education message",
    scope: SettingScope.Installation,
    defaultValue: DEFAULT_REMOVAL_MESSAGE,
  },
]);

const moderationDecisionForm = Devvit.createForm(
  (data): Form => {
    const formData = data as ModerationDecisionFormData;
    return {
      title: "SexismAi review",
      description: formData.reason,
      acceptLabel: "Apply",
      cancelLabel: "Cancel",
      fields: [
        {
          type: "string",
          name: "targetId",
          label: "Target ID",
          defaultValue: formData.targetId,
          required: true,
        },
        {
          type: "select",
          name: "kind",
          label: "Target type",
          options: [
            { label: "Comment", value: "comment" },
            { label: "Post", value: "post" },
          ],
          defaultValue: [formData.kind],
          required: true,
        },
        {
          type: "select",
          name: "action",
          label: "Moderator action",
          options: [
            { label: "Remove", value: "remove" },
            { label: "Lock", value: "lock" },
            { label: "Approve", value: "approve" },
            { label: "No action", value: "ignore" },
          ],
          defaultValue: [formData.recommendedAction],
          required: true,
        },
        {
          type: "paragraph",
          name: "note",
          label: "Moderator note",
          defaultValue: formData.reason,
        },
      ],
    };
  },
  async (event, context) => {
    const form = normalizeDecisionForm(event.values as ModerationDecisionForm);
    const targetId = form.targetId;

    if (!isModeratableId(targetId)) {
      context.ui.showToast({
        text: "SexismAi needs a valid Reddit post or comment ID before applying an action.",
        appearance: "neutral",
      });
      return;
    }

    await applyModeratorDecision(context, { ...form, targetId });
    context.ui.showToast({
      text: `SexismAi ${pastTense(form.action)} ${getTargetKind(targetId)} ${targetId}.`,
      appearance: form.action === "ignore" ? "neutral" : "success",
    });
  }
);

Devvit.addMenuItem({
  label: "Scan with SexismAi",
  description: "Assess this post or comment for sexism, harassment, and hate.",
  forUserType: "moderator",
  location: ["post", "comment"],
  onPress: async (event, context) => {
    await runSafely(context, async () => {
      if (!isModeratableId(event.targetId)) {
        context.ui.showToast({
          text: "SexismAi can only scan Reddit post and comment targets.",
          appearance: "neutral",
        });
        return;
      }

      const target = await getTargetById(context, event.targetId);
      if (!target) {
        context.ui.showToast({
          text: "SexismAi could not load that Reddit post or comment.",
          appearance: "neutral",
        });
        return;
      }

      await scanAndShowReview(context, target);
    });
  },
});

Devvit.addMenuItem({
  label: "Scan newest post with SexismAi",
  description: "Run SexismAi against the newest post in this subreddit.",
  forUserType: "moderator",
  location: "subreddit",
  onPress: async (event, context) => {
    await runSafely(context, async () => {
      const subredditName = await resolveSubredditName(context, event);
      const [post] = await context.reddit
        .getNewPosts({ subredditName, limit: 1, pageSize: 1 })
        .get(1);

      if (!post) {
        context.ui.showToast({
          text: "SexismAi could not find a recent post to scan.",
          appearance: "neutral",
        });
        return;
      }

      const target: ModerationTarget = {
        authorName: post.authorName,
        id: post.id,
        kind: "post",
        text: [post.title, post.body].filter(Boolean).join("\n\n"),
      };

      if (!target.text.trim()) {
        context.ui.showToast({
          text: "SexismAi found the newest post, but it did not have scan-ready text.",
          appearance: "neutral",
        });
        return;
      }

      await scanAndShowReview(context, target);
    });
  },
});

Devvit.addMenuItem({
  label: "SexismAi queue summary",
  description: "Show recent SexismAi moderation activity for this subreddit.",
  forUserType: "moderator",
  location: "subreddit",
  onPress: async (_event, context) => {
    await runSafely(context, async () => {
      context.ui.showToast({
        text: await getQueueSummary(context),
        appearance: "neutral",
      });
    });
  },
});

async function runSafely(
  context: Devvit.Context,
  action: () => Promise<void>
): Promise<void> {
  try {
    await action();
  } catch (error) {
    const reason = errorMessage(error);
    console.error(`SexismAi action failed: ${reason}`, error);
    context.ui.showToast({
      text: `SexismAi failed: ${reason}`,
      appearance: "neutral",
    });
  }
}

async function scanAndShowReview(
  context: Devvit.Context,
  target: ModerationTarget
): Promise<void> {
  const cached = await getCachedScanForTarget(context, target.id);
  if (cached) {
    context.ui.showToast({
      text: "SexismAi is using a recent scan result for this item.",
      appearance: "neutral",
    });
    showModerationReview(context, cached);
    return;
  }

  await assertGeminiFetchReady(context);

  let result: ModerationResult;
  try {
    result = await analyzeText(context, target.text);
  } catch (error) {
    if (isDevvitFetchRateLimitError(error)) {
      await rememberGeminiFetchCooldown(context);
    }
    throw error;
  }

  const record: ModerationRecord = {
    ...result,
    id: createRecordId(target.id),
    kind: target.kind,
    targetId: target.id,
    authorName: target.authorName ?? "unknown",
    source: "manual",
    action: "ignore",
    createdAt: new Date().toISOString(),
    excerpt: summarize(target.text),
  };

  await saveScan(context, record);
  showModerationReview(context, record);
}

function showModerationReview(
  context: Devvit.Context,
  record: ModerationRecord
): void {
  context.ui.showForm(moderationDecisionForm, {
    kind: record.kind,
    reason: formatResult(record),
    recommendedAction: record.flagged ? "remove" : "ignore",
    targetId: record.targetId,
  });
}

async function analyzeText(
  context: Devvit.Context,
  text: string
): Promise<ModerationResult> {
  const appSettings = await getAppSettings(context);
  const normalizedText = text.trim().slice(0, MAX_SCAN_TEXT_LENGTH);

  if (!normalizedText) {
    return {
      flagged: false,
      verdict: "clear",
      score: 0,
      sexismScore: 0,
      toxicityScore: 0,
      categories: ["empty-content"],
      reason: "No text content was available for Gemini moderation.",
      provider: "gemini",
    };
  }

  if (!appSettings.geminiApiKey) {
    throw new Error(
      "Gemini API key is required for real moderation. Set geminiApiKey in Devvit settings."
    );
  }

  return analyzeWithGemini(normalizedText, appSettings);
}

async function analyzeWithGemini(
  text: string,
  appSettings: AppSettings
): Promise<ModerationResult> {
  if (!appSettings.geminiApiKey) {
    throw new Error("Gemini API key is not configured");
  }

  const body: GeminiGenerateContentBody = {
    systemInstruction: {
      parts: [
        {
          text: "You are a strict Reddit moderation classifier. Return only JSON. Score sexism and general toxicity separately from 0 to 1. Use categories from sexism, toxicity, hate, harassment, none.",
        },
      ],
    },
    contents: [
      {
        parts: [
          {
            text: `Generate a JSON moderation result for this Reddit content. The JSON must include sexismScore, toxicityScore, categories, and reason.\n\nContent:\n${text}`,
          },
        ],
      },
    ],
    generationConfig: {
      response_mime_type: "application/json",
      response_schema: {
        type: "OBJECT",
        properties: {
          sexismScore: { type: "NUMBER" },
          toxicityScore: { type: "NUMBER" },
          categories: {
            type: "ARRAY",
            items: { type: "STRING" },
          },
          reason: { type: "STRING" },
        },
        required: ["sexismScore", "toxicityScore", "categories", "reason"],
      },
      temperature: 0,
      maxOutputTokens: 220,
    },
    safetySettings: [
      { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
      { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" },
    ],
  };

  let response: Response;
  try {
    response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${appSettings.geminiModel}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": appSettings.geminiApiKey,
        },
        body: JSON.stringify(body),
      }
    );
  } catch (error) {
    const reason = errorMessage(error);
    if (isDevvitFetchRateLimitMessage(reason)) {
      throw new Error(
        "Devvit temporarily rate-limited outbound Gemini requests before Google received the scan. Wait about 60 seconds and try again."
      );
    }
    throw new Error(
      `Gemini request could not be sent through Devvit HTTP fetch: ${reason}`
    );
  }

  if (!response.ok) {
    throw new Error(
      await formatGeminiHttpError(response, appSettings.geminiModel)
    );
  }

  const data = (await response.json()) as GeminiGenerateContentResponse;
  const content = data.candidates?.[0]?.content?.parts?.find(
    (item) => typeof item.text === "string"
  )?.text;
  if (!content) {
    const blockReason = data.promptFeedback?.blockReason;
    throw new Error(
      blockReason
        ? `Gemini moderation response was blocked before JSON output: ${blockReason}`
        : "Gemini moderation response did not include JSON text"
    );
  }

  let parsed: GeminiModerationPayload;
  try {
    parsed = JSON.parse(content) as GeminiModerationPayload;
  } catch (error) {
    throw new Error(
      `Gemini moderation returned invalid JSON: ${errorMessage(error)}`
    );
  }

  const sexismScore = clampScore(asNumber(parsed.sexismScore, 0));
  const toxicityScore = clampScore(asNumber(parsed.toxicityScore, 0));
  const categories = normalizeCategories(parsed.categories);
  const reason =
    typeof parsed.reason === "string" && parsed.reason.trim()
      ? parsed.reason.trim()
      : "Gemini returned a moderation score without an explanation.";

  const score = Math.max(sexismScore, toxicityScore);
  const toxicityCategories =
    toxicityScore >= appSettings.toxicityThreshold
      ? categories.filter(
          (category) => category !== "sexism" && category !== "none"
        )
      : [];
  const flaggedCategories = [
    ...(sexismScore >= appSettings.sexismThreshold ? ["sexism"] : []),
    ...(toxicityScore >= appSettings.toxicityThreshold &&
    toxicityCategories.length === 0
      ? ["toxicity"]
      : toxicityCategories),
  ];
  const uniqueFlaggedCategories = Array.from(new Set(flaggedCategories));
  const flagged = uniqueFlaggedCategories.length > 0;

  return {
    flagged,
    verdict: flagged ? "flagged" : "clear",
    score,
    sexismScore,
    toxicityScore,
    categories: flagged ? uniqueFlaggedCategories : ["none"],
    reason: flagged
      ? `Gemini moderation crossed the configured threshold for ${uniqueFlaggedCategories.join(" and ")}. ${reason}`
      : `Gemini moderation stayed below configured thresholds. ${reason}`,
    provider: "gemini",
  };
}

async function getAppSettings(context: Devvit.Context): Promise<AppSettings> {
  const [
    actionMode,
    sexismThreshold,
    toxicityThreshold,
    notifyAuthor,
    removalMessage,
    geminiApiKey,
    geminiModel,
  ] = await Promise.all([
    context.settings.get("actionMode"),
    context.settings.get("sexismThreshold"),
    context.settings.get("toxicityThreshold"),
    context.settings.get("notifyAuthor"),
    context.settings.get("removalMessage"),
    context.settings.get("geminiApiKey"),
    context.settings.get("geminiModel"),
  ]);

  const selectedActionMode = firstSelectValue(actionMode);

  return {
    actionMode: selectedActionMode === "remove" ? "remove" : "monitor",
    sexismThreshold: clampScore(asNumber(sexismThreshold, 0.72)),
    toxicityThreshold: clampScore(asNumber(toxicityThreshold, 0.85)),
    notifyAuthor: Boolean(notifyAuthor),
    removalMessage:
      typeof removalMessage === "string" && removalMessage.trim()
        ? removalMessage.trim()
        : DEFAULT_REMOVAL_MESSAGE,
    geminiApiKey: asSecret(geminiApiKey),
    geminiModel: normalizeGeminiModel(geminiModel),
  };
}

async function getTargetById(
  context: Devvit.Context,
  targetId: ModeratableId
): Promise<ModerationTarget | null> {
  if (isCommentId(targetId)) {
    const comment = await context.reddit.getCommentById(targetId);
    return {
      authorName: comment.authorName,
      id: targetId,
      kind: "comment",
      text: comment.body ?? "",
    };
  }

  const post = await context.reddit.getPostById(targetId);
  return {
    authorName: post.authorName,
    id: targetId,
    kind: "post",
    text: [post.title, post.body].filter(Boolean).join("\n\n"),
  };
}

async function resolveSubredditName(
  context: Devvit.Context,
  event: MenuItemOnPressEvent
): Promise<string> {
  if (isSubredditId(event.targetId)) {
    const subreddit = await context.reddit.getSubredditInfoById(event.targetId);
    if (subreddit.name) return subreddit.name;
  }

  if (context.subredditName) return context.subredditName;

  const subreddit = await context.reddit.getSubredditById(context.subredditId);
  if (!subreddit)
    throw new Error("SexismAi could not resolve the current subreddit.");
  return subreddit.name;
}

async function applyModeratorDecision(
  context: Devvit.Context,
  form: { action: DecisionAction; targetId: ModeratableId }
): Promise<void> {
  if (form.action === "ignore") return;

  if (form.action === "remove") {
    await removeTarget(context, form.targetId);
    return;
  }

  const target = await getTargetObject(context, form.targetId);
  if (form.action === "lock") {
    await target.lock();
    return;
  }

  if (form.action === "approve") {
    await target.approve();
  }
}

async function getTargetObject(
  context: Devvit.Context,
  targetId: ModeratableId
) {
  if (isCommentId(targetId)) return context.reddit.getCommentById(targetId);
  return context.reddit.getPostById(targetId);
}

async function removeTarget(
  context: Devvit.Context,
  targetId: ModeratableId
): Promise<void> {
  await context.reddit.remove(targetId, false);
}

async function saveScan(
  context: Devvit.Context,
  record: ModerationRecord
): Promise<void> {
  await context.redis.set(`sexismai:scan:${record.id}`, JSON.stringify(record));
  await context.redis.set(createTargetScanKey(record.targetId), record.id);
  await context.redis.zAdd(RECENT_SCANS_KEY, {
    member: record.id,
    score: Date.now(),
  });
  await context.redis.zRemRangeByRank(RECENT_SCANS_KEY, 0, -51);
}

async function getCachedScanForTarget(
  context: Devvit.Context,
  targetId: ModeratableId
): Promise<ModerationRecord | null> {
  const recordId = await context.redis.get(createTargetScanKey(targetId));
  if (!recordId) return null;

  const rawRecord = await context.redis.get(`sexismai:scan:${recordId}`);
  if (!rawRecord) return null;

  const record = JSON.parse(rawRecord) as ModerationRecord;
  const createdAt = Date.parse(record.createdAt);
  if (
    !Number.isFinite(createdAt) ||
    Date.now() - createdAt > SCAN_CACHE_MAX_AGE_MS
  ) {
    return null;
  }

  return record;
}

async function assertGeminiFetchReady(context: Devvit.Context): Promise<void> {
  const rawCooldownUntil = await context.redis.get(GEMINI_FETCH_COOLDOWN_KEY);
  const cooldownUntil = rawCooldownUntil ? Number(rawCooldownUntil) : 0;
  if (!Number.isFinite(cooldownUntil) || cooldownUntil <= Date.now()) return;

  const secondsLeft = Math.max(
    1,
    Math.ceil((cooldownUntil - Date.now()) / 1000)
  );
  throw new Error(
    `Devvit is temporarily rate-limiting Gemini HTTP fetches. Try again in about ${secondsLeft} seconds.`
  );
}

async function rememberGeminiFetchCooldown(
  context: Devvit.Context
): Promise<void> {
  await context.redis.set(
    GEMINI_FETCH_COOLDOWN_KEY,
    String(Date.now() + GEMINI_FETCH_COOLDOWN_MS)
  );
}

async function getQueueSummary(context: Devvit.Context): Promise<string> {
  const entries = await context.redis.zRange(RECENT_SCANS_KEY, 0, 9, {
    by: "rank",
    reverse: true,
  });
  if (!entries.length) return "SexismAi has not recorded any scans yet.";

  const records = await context.redis.mGet(
    entries.map(({ member }) => `sexismai:scan:${member}`)
  );
  const parsed = records
    .map((record) => (record ? (JSON.parse(record) as ModerationRecord) : null))
    .filter((record): record is ModerationRecord => Boolean(record));
  const flagged = parsed.filter((record) => record.flagged).length;
  const removed = parsed.filter((record) => record.action === "remove").length;

  return `SexismAi recent scans: ${parsed.length}; flagged: ${flagged}; removed: ${removed}. Latest: ${parsed[0]?.verdict ?? "none"} ${parsed[0]?.kind ?? ""}.`;
}

function normalizeCategories(value: unknown): string[] {
  if (!Array.isArray(value)) return ["none"];
  const categories = value
    .filter((category): category is string => typeof category === "string")
    .map((category) => category.toLowerCase().trim())
    .filter((category) =>
      ["sexism", "toxicity", "hate", "harassment", "none"].includes(category)
    );
  return categories.length ? Array.from(new Set(categories)) : ["none"];
}

function normalizeDecisionForm(form: ModerationDecisionForm): {
  action: DecisionAction;
  kind: TargetKind;
  note?: string;
  targetId: string;
} {
  const kind = firstSelectValue(form.kind);
  return {
    targetId: String(form.targetId ?? "").trim(),
    kind: kind === "post" ? "post" : "comment",
    action: normalizeDecisionAction(form.action),
    note: typeof form.note === "string" ? form.note : undefined,
  };
}

function normalizeDecisionAction(action: unknown): DecisionAction {
  const selected = firstSelectValue(action);
  if (selected === "remove" || selected === "lock" || selected === "approve")
    return selected;
  return "ignore";
}

function firstSelectValue(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

function createRecordId(targetId: string): string {
  return `${Date.now()}:${targetId}`;
}

function createTargetScanKey(targetId: string): string {
  return `sexismai:latest-scan:${targetId}`;
}

function summarize(text: string): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  return singleLine.length > 180
    ? `${singleLine.slice(0, 177)}...`
    : singleLine;
}

function formatResult(result: ModerationResult): string {
  return `${result.verdict.toUpperCase()} | score ${result.score.toFixed(2)} | sexism ${result.sexismScore.toFixed(2)} | toxicity ${result.toxicityScore.toFixed(2)} | ${result.reason}`;
}

function clampScore(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return "Unknown error";
  }
}

function isDevvitFetchRateLimitError(error: unknown): boolean {
  return isDevvitFetchRateLimitMessage(errorMessage(error));
}

function isDevvitFetchRateLimitMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("too many requests") &&
    normalized.includes("http request")
  );
}

async function formatGeminiHttpError(
  response: Response,
  model: string
): Promise<string> {
  const responseBody = await response.text();
  let message = responseBody;

  try {
    const parsed = JSON.parse(responseBody) as { error?: { message?: string } };
    if (
      typeof parsed.error?.message === "string" &&
      parsed.error.message.trim()
    ) {
      message = parsed.error.message.trim();
    }
  } catch {
    message = responseBody.trim();
  }

  message = summarizeProviderError(message);

  if (response.status === 429) {
    return `Gemini quota blocked this real scan for ${model}. Check the API key's Google AI Studio rate limits, create a new API key/project with available quota, or enable billing. Google said: ${message}`;
  }

  if (
    response.status === 400 ||
    response.status === 401 ||
    response.status === 403
  ) {
    return `Gemini rejected the API request with ${response.status}. Check geminiApiKey, model name, and API access. Google said: ${message}`;
  }

  return `Gemini moderation returned ${response.status}: ${message}`;
}

function summarizeProviderError(message: string): string {
  const singleLine = message.replace(/\s+/g, " ").trim();
  return singleLine.length > 240
    ? `${singleLine.slice(0, 237)}...`
    : singleLine;
}

function asNumber(value: unknown, defaultValue: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return defaultValue;
}

function asSecret(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asString(value: unknown, defaultValue: string): string {
  return typeof value === "string" && value.trim()
    ? value.trim()
    : defaultValue;
}

function normalizeGeminiModel(value: unknown): string {
  const model = asString(value, GEMINI_DEFAULT_MODEL);
  if (model === "gemini-2.0-flash" || model === "gemini-2.0-flash-lite") {
    return GEMINI_DEFAULT_MODEL;
  }
  return model;
}

function isCommentId(id: string): id is CommentId {
  return id.startsWith("t1_");
}

function isPostId(id: string): id is PostId {
  return id.startsWith("t3_");
}

function isSubredditId(id: string): id is SubredditId {
  return id.startsWith("t5_");
}

function isModeratableId(id: string): id is ModeratableId {
  return isCommentId(id) || isPostId(id);
}

function getTargetKind(id: ModeratableId): TargetKind {
  return isCommentId(id) ? "comment" : "post";
}

function pastTense(action: DecisionAction): string {
  switch (action) {
    case "approve":
      return "approved";
    case "lock":
      return "locked";
    case "remove":
      return "removed";
    case "ignore":
      return "left unchanged";
  }
}

export default Devvit;

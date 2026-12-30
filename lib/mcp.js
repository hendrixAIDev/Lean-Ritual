"use strict";
const { corsHeaders } = require("./oauth");

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const MAX_MCP_BATCH = 16;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TIMEZONE_WRITE_PARAM_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  pattern: "^[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)*$",
  description: "Optional IANA timezone (e.g. 'America/Los_Angeles', 'America/New_York', 'Europe/Brussels'). Resolves 'today' in this IANA timezone when date is omitted and saves it to your profile for future logs.",
};
const TIMEZONE_READ_PARAM_SCHEMA = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  pattern: "^[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+)*$",
  description: "Optional IANA timezone (e.g. 'America/Los_Angeles', 'America/New_York', 'Europe/Brussels'). Resolves 'today' in this IANA timezone for this query without modifying saved account preferences.",
};
const DATE_SENSITIVE_WRITE_TOOLS = new Set(["log_checkin", "log_meal_macros", "log_workout_sets", "apply_plan_adjustment"]);
const DATE_SENSITIVE_READ_TOOLS = new Set(["get_today_workout", "get_progress_summary", "get_14d_review_context"]);

const TOOL_SPECS = [
  {
    name: "log_checkin",
    operationId: "logCheckin",
    method: "POST",
    restPath: "/api/connector/v1/checkin",
    requiredScope: "fitness:write",
    description: "Log daily morning body weight (kg or lb, stored losslessly in kg), optional steps, body fat %, sleep, and note. Works immediately even on a new 1-tap account. Returns 7-day moving average, 7-day delta, and a 1-tap Receipt Deep-Link (recording a single-use receipt link in SQLite when authorized). Fitness calculations and response construction are deterministic; no server-side AI or language model writes, parses, or modifies the response.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      required: ["weight"],
      properties: {
        weight: { type: "number", description: "Body weight value in kg or lb." },
        unit: { type: "string", enum: ["kg", "lb"], description: "Weight unit (defaults to user profile unit or kg)." },
        steps: { type: "integer", minimum: 0, maximum: 200000, description: "Optional daily step count." },
        bf: { type: "number", minimum: 3, maximum: 59, description: "Optional body fat percentage." },
        sleep: { type: "number", minimum: 0, maximum: 24, description: "Optional sleep hours." },
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional local YYYY-MM-DD date (defaults to today in the supplied or saved profile timezone, or UTC if unset; cannot exceed local today, or UTC+14 when no account timezone is configured)." },
        timezone: TIMEZONE_WRITE_PARAM_SCHEMA,
        note: { type: "string", maxLength: 240, description: "Optional check-in note." },
      },
    },
  },
  {
    name: "log_meal_macros",
    operationId: "logMealMacros",
    method: "POST",
    restPath: "/api/connector/v1/meals",
    requiredScope: "fitness:write",
    description: "Log a meal's calories and macros (protein, optional carbs/fat). Automatically computes 2-main-meal day completeness, remaining daily kcal/protein targets, and a Receipt Deep-Link (recording a single-use receipt link in SQLite when authorized). Fitness calculations and response construction are deterministic; no server-side AI or language model writes, parses, or modifies the response.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      required: ["slot", "name", "kcal", "proteinG"],
      properties: {
        slot: { type: "string", enum: ["breakfast", "lunch", "dinner", "snack", "pre-workout", "post-workout"], description: "Meal slot." },
        name: { type: "string", minLength: 1, maxLength: 200, description: "Short meal description." },
        kcal: { type: "number", minimum: 0, maximum: 15000, description: "Estimated total calories." },
        proteinG: { type: "number", minimum: 0, maximum: 1000, description: "Estimated protein in grams." },
        carbsG: { type: "number", minimum: 0, maximum: 2000, description: "Optional carbs in grams." },
        fatG: { type: "number", minimum: 0, maximum: 1000, description: "Optional fat in grams." },
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional local YYYY-MM-DD date (defaults to today in the supplied or saved profile timezone, or UTC if unset; cannot exceed local today, or UTC+14 when no account timezone is configured)." },
        timezone: TIMEZONE_WRITE_PARAM_SCHEMA,
        mealsComplete: { type: "boolean", description: "Optional explicit override marking all meals logged for the day." },
      },
    },
  },
  {
    name: "get_today_workout",
    operationId: "getTodayWorkout",
    method: "GET",
    restPath: "/api/connector/v1/workout/today",
    requiredScope: "fitness:read",
    description: "Get today's (or a specific date's) scheduled or next workout routine with double-progression load targets, warm-up sets, personal exercise notes, and video links. Authorized shadow-account calls may also record a single-use Receipt Deep-Link in SQLite. Fitness calculations and response construction are deterministic; no server-side AI or language model writes, parses, or modifies the response.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional local YYYY-MM-DD date (defaults to today in the supplied or saved profile timezone, or UTC if unset; allows inclusive upcoming workout schedule preview up to +14 days ahead of local today, or UTC+14 when no account timezone is configured)." },
        timezone: TIMEZONE_READ_PARAM_SCHEMA,
        sessionKey: { type: "string", description: "Optional session key override (push, pull, legs, or custom routine id)." },
        unit: { type: "string", enum: ["kg", "lb"], description: "Optional display unit override." },
      },
    },
  },
  {
    name: "log_workout_sets",
    operationId: "logWorkoutSets",
    method: "POST",
    restPath: "/api/connector/v1/workout/sets",
    requiredScope: "fitness:write",
    description: "Log completed strength training sets and/or low-impact cardio. Computes total volume, detects lift PR breakthroughs, updates optional exercise notes, and returns a Receipt Deep-Link (recording a single-use receipt link in SQLite when authorized). Fitness calculations and response construction are deterministic; no server-side AI or language model writes, parses, or modifies the response.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional local YYYY-MM-DD date (defaults to today in the supplied or saved profile timezone, or UTC if unset; cannot exceed local today, or UTC+14 when no account timezone is configured)." },
        timezone: TIMEZONE_WRITE_PARAM_SCHEMA,
        sessionKey: { type: "string", description: "Optional session key (push, pull, legs, custom)." },
        unit: { type: "string", enum: ["kg", "lb"], description: "Load unit for weights." },
        exercises: {
          type: "array",
          items: {
            type: "object",
            required: ["name", "sets"],
            properties: {
              name: { type: "string", minLength: 1, maxLength: 120 },
              note: { type: "string", maxLength: 200 },
              sets: {
                type: "array",
                minItems: 1,
                items: {
                  type: "object",
                  properties: {
                    weight: { type: "number", minimum: 0 },
                    reps: { type: "integer", minimum: 1 },
                    seconds: { type: "integer", minimum: 1 },
                  },
                },
              },
            },
          },
        },
        cardio: {
          type: "object",
          required: ["modality", "minutes"],
          properties: {
            modality: { type: "string", enum: ["incline_walk", "run", "bike", "stairmaster", "elliptical", "row", "swim", "jump_rope", "hiit", "other"] },
            minutes: { type: "integer", minimum: 1, maximum: 600 },
            intensity: { type: "string", enum: ["low", "mod", "high"] },
            note: { type: "string", maxLength: 120 },
          },
        },
      },
    },
  },
  {
    name: "get_progress_summary",
    operationId: "getProgressSummary",
    method: "GET",
    restPath: "/api/connector/v1/progress",
    requiredScope: "fitness:read",
    description: "Get 7-day vs prior-7-day moving-average weight trend, complete-meal-day macro adherence, recent top lifts, stalled lifts, AI credit balance, and a Receipt Deep-Link (authorized shadow-account calls may record a single-use receipt link in SQLite). Fitness calculations and response construction are deterministic; no server-side AI or language model writes, parses, or modifies the response.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 7, maximum: 90, description: "Summary window in days (default 14)." },
        endDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional local YYYY-MM-DD end date (defaults to today in the supplied or saved profile timezone, or UTC if unset; cannot exceed local today, or UTC+14 when no account timezone is configured)." },
        timezone: TIMEZONE_READ_PARAM_SCHEMA,
        unit: { type: "string", enum: ["kg", "lb"], description: "Optional display unit override." },
      },
    },
  },
  {
    name: "get_14d_review_context",
    operationId: "get14dReviewContext",
    method: "GET",
    restPath: "/api/connector/v1/review-context",
    requiredScope: "fitness:read",
    description: "Return structured 14-day weight, macro, workout, and cardio logs plus Lean Ritual's Bigger, Leaner, Stronger coaching rules. Authorized shadow-account calls may also record a single-use Receipt Deep-Link in SQLite. Fitness calculations and response construction are deterministic; no server-side AI or language model writes, parses, or modifies the response.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: "object",
      properties: {
        endDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional local YYYY-MM-DD end date (defaults to today in the supplied or saved profile timezone, or UTC if unset; cannot exceed local today, or UTC+14 when no account timezone is configured)." },
        timezone: TIMEZONE_READ_PARAM_SCHEMA,
        unit: { type: "string", enum: ["kg", "lb"], description: "Optional display unit override." },
      },
    },
  },
  {
    name: "apply_plan_adjustment",
    operationId: "applyPlanAdjustment",
    method: "POST",
    restPath: "/api/connector/v1/plan/adjust",
    requiredScope: "fitness:write",
    description: "Initialize or adjust user profile and training/nutrition plan parameters (stats, unit, goal, scheduleMode, calorie/protein adjustment, or exercise swap) with automatic undo snapshot and optional single-use Receipt Deep-Link recorded in SQLite. Fitness calculations and response construction are deterministic; no server-side AI or language model writes, parses, or modifies the response.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      properties: {
        sex: { type: "string", enum: ["m", "f"] },
        age: { type: "integer", minimum: 18, maximum: 90 },
        heightCm: { type: "number", minimum: 120, maximum: 230 },
        weight: { type: "number", minimum: 20, maximum: 770 },
        weightUnit: { type: "string", enum: ["kg", "lb"] },
        bf: { type: "number", minimum: 3, maximum: 55 },
        goal: { type: "string", enum: ["cut", "maintain", "bulk", "auto"] },
        steps: { type: "integer", minimum: 500, maximum: 50000 },
        activity: { type: "number", minimum: 1.2, maximum: 1.9 },
        scheduleMode: { type: "string", enum: ["fixed", "flexible"] },
        trainDays: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 } },
        kcalAdjust: { type: "integer", minimum: -600, maximum: 600 },
        proteinOverrideG: { type: ["integer", "null"], minimum: 50, maximum: 350 },
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional local YYYY-MM-DD effective date (defaults to today in the supplied or saved profile timezone, or UTC if unset; cannot exceed local today, or UTC+14 when no account timezone is configured)." },
        timezone: TIMEZONE_WRITE_PARAM_SCHEMA,
        exerciseSwap: {
          type: "object",
          required: ["from", "to"],
          properties: {
            from: { type: "string" },
            to: { type: "string" },
          },
        },
      },
    },
  },
  {
    name: "submit_feedback",
    operationId: "submitFeedback",
    method: "POST",
    restPath: "/api/connector/v1/feedback",
    requiredScope: "feedback:write",
    description: "Submit product feedback, bug reports, or feature requests directly to the Lean Ritual team. Stores feedback in SQLite and, when an operator alert webhook is configured, may send a metadata-only HTTPS notification (category, feedback ID, timestamp, screenshot flag — never message text or PII). Response construction is deterministic; no server-side AI or language model writes, parses, or modifies the response.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: "object",
      required: ["kind", "message"],
      properties: {
        kind: { type: "string", enum: ["bug", "ux", "feature", "praise", "error_report"], description: "Feedback category." },
        message: { type: "string", minLength: 1, maxLength: 2000, description: "Feedback message." },
        page: { type: "string", maxLength: 64, description: "Optional page or workflow context." },
        context: { type: "string", maxLength: 240, description: "Optional extra technical context." },
      },
    },
  },
];

function buildOpenApiSpec(origin) {
  const paths = {};
  for (const tool of TOOL_SPECS) {
    const isGet = tool.method === "GET";
    const isDateWrite = DATE_SENSITIVE_WRITE_TOOLS.has(tool.name);
    const isDateRead = DATE_SENSITIVE_READ_TOOLS.has(tool.name);
    const responseSchema = { type: "object", additionalProperties: true };
    if (isDateWrite || isDateRead) {
      responseSchema.properties = {
        ok: { type: "boolean" },
        date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Resolved local calendar date (YYYY-MM-DD)." },
        ...(isDateWrite
          ? { logged_for: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Calendar date this entry was logged for (YYYY-MM-DD)." } }
          : { as_of_date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Calendar date this read or rolling window ends on (YYYY-MM-DD)." } }),
        timezone: { type: "string", description: "Effective IANA timezone used to resolve today's date (or 'UTC' on fallback)." },
        timezone_source: { type: "string", enum: ["request", "profile", "utc_fallback", "explicit_date"], description: "How the calendar date and timezone were resolved." },
        timezone_hint: { type: "string", description: "Present only when no timezone is saved and neither date nor timezone was supplied, falling back to UTC." },
      };
    }
    const op = {
      operationId: tool.operationId,
      summary: tool.name.replace(/_/g, " "),
      description: tool.description,
      security: [{ oauth2: [tool.requiredScope] }],
      responses: {
        "200": {
          description: "Successful deterministic tool result",
          content: {
            "application/json": {
              schema: responseSchema,
            },
          },
        },
        "400": { description: "Invalid input parameters" },
        "401": { description: "Missing or invalid Bearer token" },
      },
    };
    if (isGet) {
      op.parameters = Object.entries(tool.inputSchema.properties || {}).map(([name, schema]) => ({
        name,
        in: "query",
        required: false,
        description: schema.description || "",
        schema,
      }));
    } else {
      op.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: tool.inputSchema,
          },
        },
      };
    }
    paths[tool.restPath] = { [tool.method.toLowerCase()]: op };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "Lean Ritual Connector API",
      version: "1.0.0",
      description: "Deterministic Bigger, Leaner, Stronger workout logging, remaining-macro meal tracking, 7-day moving-average weight check-ins, and 14-day review context. Fitness calculations and response construction are deterministic (authorized shadow-account calls may record single-use receipt links in SQLite, and feedback submissions may send an optional metadata-only HTTPS operator alert when configured); no server-side AI or language model writes, parses, or modifies responses.",
      termsOfService: `${origin}/terms.html`,
      contact: {
        name: "Lean Ritual Support",
        url: `${origin}/privacy.html`,
      },
    },
    externalDocs: {
      description: "Privacy Notice & Training Guide",
      url: `${origin}/privacy.html`,
    },
    servers: [{ url: origin }],
    components: {
      securitySchemes: {
        oauth2: {
          type: "oauth2",
          flows: {
            authorizationCode: {
              authorizationUrl: `${origin}/oauth/authorize`,
              tokenUrl: `${origin}/oauth/token`,
              scopes: {
                "fitness:read": "Read workout plans, progress trends, and 14-day review data",
                "fitness:write": "Log check-ins, meals, workouts, cardio, and plan adjustments",
                "feedback:write": "Submit product feedback",
              },
            },
          },
        },
      },
    },
    paths,
  };
}

function formatToolResultText(name, result) {
  const lines = [];
  const tzTag = result.timezone ? ` (${result.timezone})` : "";
  if (name === "log_checkin") {
    lines.push(`Logged for ${result.date}${tzTag}: ${result.weightDisplay} ${result.unit}${result.steps != null ? ` · ${result.steps} steps` : ""}.`);
    if (result.avg7dDisplay != null) {
      const deltaStr = result.delta7dDisplay != null ? ` (${result.delta7dDisplay >= 0 ? "+" : ""}${result.delta7dDisplay} ${result.unit} vs prior 7d)` : "";
      lines.push(`7-day avg: ${result.avg7dDisplay} ${result.unit}${deltaStr}.`);
    }
  } else if (name === "log_meal_macros") {
    lines.push(`Logged for ${result.date}${tzTag} — ${result.meal.name} (${result.meal.slot}): ${result.meal.kcal} kcal, ${result.meal.proteinG}g protein.`);
    lines.push(`Daily total: ${result.dailyTotals.kcal} kcal, ${result.dailyTotals.proteinG}g protein (${result.isComplete ? "day complete" : `${result.distinctMainSlots}/2 main meals`}).`);
    if (result.remaining) {
      lines.push(`Remaining today: ${result.remaining.kcal} kcal, ${result.remaining.proteinG}g protein.`);
    }
  } else if (name === "get_today_workout") {
    lines.push(`${result.isRestDay ? "Rest day" : result.title} (${result.date}${result.timezone ? `, ${result.timezone}` : ""}): ${result.exercises.length} exercises.`);
    if (result.note) lines.push(result.note);
  } else if (name === "log_workout_sets") {
    lines.push(`Workout logged for ${result.date}${tzTag}: ${result.exercisesLogged} exercises, ${result.totalSets} sets, ${result.totalVolumeDisplay} ${result.unit} total volume.`);
    if (result.prs && result.prs.length) {
      lines.push(`PRs: ${result.prs.map(p => `${p.exercise} (${p.topSet})`).join(", ")}.`);
    }
    if (result.cardio) {
      lines.push(`Cardio: ${result.cardio.type} ${result.cardio.minutes} min (~${result.cardio.kcal} kcal).`);
    }
  } else if (name === "get_progress_summary") {
    lines.push(`${result.windowDays}-day summary (${result.startDate} to ${result.endDate}${result.timezone ? `, ${result.timezone}` : ""}): ${result.training.workoutDays} workouts, ${result.nutrition.completeMealDays} complete meal days.`);
    if (result.weight.avg7dDisplay != null) {
      lines.push(`7-day avg weight: ${result.weight.avg7dDisplay} ${result.unit}.`);
    }
  } else if (name === "get_14d_review_context") {
    lines.push(`14-day review context (${result.startDate} to ${result.endDate}${result.timezone ? `, ${result.timezone}` : ""}): ${result.dailyRecords.length} active days loaded with BLS coaching rules.`);
  } else if (name === "apply_plan_adjustment") {
    lines.push(`Plan updated for ${result.date}${tzTag} (${result.changes.join(", ") || "initialized"}). Daily target: ${result.targets?.kcal ?? "?"} kcal, ${result.targets?.proteinG ?? "?"}g protein.`);
  } else if (name === "submit_feedback") {
    lines.push(`Feedback received (#${result.id}, surface=${result.surface}). Thank you!`);
  }
  if (result.timezone_hint) lines.push(result.timezone_hint);
  if (result.receiptMarkdown) lines.push(result.receiptMarkdown);
  if (result.pwaHint) lines.push(result.pwaHint);
  return lines.join("\n");
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(),
    ...extraHeaders,
  });
  res.end(body);
}

function createMcpAndOpenApi({ baseURL, oauth, tools, readBody }) {
  const origin = new URL(baseURL).origin;
  const openApiSpec = buildOpenApiSpec(origin);

  function resolveSurface(req, defaultSurface) {
    const clientHdr = String(req.headers["x-leanritual-client"] || "").trim().toLowerCase();
    if (clientHdr === "cli") return "cli";
    return defaultSurface;
  }

  async function invokeTool(name, user, args, { surface, scope, res }) {
    const opts = { surface, scope, res };
    switch (name) {
      case "log_checkin": return tools.logCheckin(user, args, opts);
      case "log_meal_macros": return tools.logMealMacros(user, args, opts);
      case "get_today_workout": return tools.getTodayWorkout(user, args, opts);
      case "log_workout_sets": return tools.logWorkoutSets(user, args, opts);
      case "get_progress_summary": return tools.getProgressSummary(user, args, opts);
      case "get_14d_review_context": return tools.get14dReviewContext(user, args, opts);
      case "apply_plan_adjustment": return tools.applyPlanAdjustment(user, args, opts);
      case "submit_feedback": return tools.submitFeedback(user, args, { surface });
      default: {
        const err = new Error(`Unknown tool: ${name}`);
        err.status = 404;
        err.code = "unknown_tool";
        throw err;
      }
    }
  }

  function unauthorizedJson(res) {
    return sendJson(
      res,
      401,
      {
        error: "unauthorized",
        message: "Bearer token required. Discover OAuth metadata at /.well-known/oauth-protected-resource.",
      },
      { "WWW-Authenticate": oauth.wwwAuthenticateHeader() }
    );
  }

  function insufficientScopeJson(res, requiredScope, rpcId = undefined) {
    const body = rpcId !== undefined
      ? { jsonrpc: "2.0", id: rpcId, error: { code: -32003, message: `insufficient_scope: requires ${requiredScope}` }, error_code: "insufficient_scope" }
      : { error: "insufficient_scope", message: `Token lacks required scope: ${requiredScope}`, required_scope: requiredScope };
    return sendJson(
      res,
      403,
      body,
      { "WWW-Authenticate": oauth.wwwAuthenticateHeader(`error="insufficient_scope", scope="${requiredScope}"`) }
    );
  }

  function consentRequiredJson(res) {
    return sendJson(res, 403, {
      error: "consent_required",
      message: "Please review and accept Terms of Use and Privacy Notice in Lean Ritual before using connectors.",
    });
  }

  async function handleJsonRpcMessage(msg, authCtx, surface, res) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return { status: 200, payload: { jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" } } };
    }
    const id = Object.prototype.hasOwnProperty.call(msg, "id") ? msg.id : undefined;
    const isNotification = id === undefined;

    if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
      return null;
    }
    if (msg.method === "initialize") {
      const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
      const version = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      return {
        status: 200,
        payload: {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "lean-ritual-mcp", version: "1.0.0" },
          },
        },
      };
    }
    if (msg.method === "ping") {
      return isNotification ? null : { status: 200, payload: { jsonrpc: "2.0", id, result: {} } };
    }
    if (msg.method === "tools/list") {
      return {
        status: 200,
        payload: {
          jsonrpc: "2.0",
          id: id ?? null,
          result: {
            tools: TOOL_SPECS.map(t => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
              annotations: t.annotations,
            })),
          },
        },
      };
    }
    if (msg.method === "tools/call") {
      const toolName = String(msg.params?.name || "");
      const toolArgs = msg.params?.arguments && typeof msg.params.arguments === "object" && !Array.isArray(msg.params.arguments)
        ? msg.params.arguments
        : {};
      const spec = TOOL_SPECS.find(t => t.name === toolName);
      if (!spec) {
        return { status: 200, payload: { jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: `Unknown tool: ${toolName}` } } };
      }
      if (!oauth.hasScope(authCtx.scope, spec.requiredScope)) {
        return {
          status: 403,
          requiredScope: spec.requiredScope,
          payload: {
            jsonrpc: "2.0",
            id: id ?? null,
            error: { code: -32003, message: `insufficient_scope: requires ${spec.requiredScope}` },
            error_code: "insufficient_scope",
          },
        };
      }
      try {
        const result = await invokeTool(toolName, authCtx.user, toolArgs, { surface, scope: authCtx.scope, res });
        return {
          status: 200,
          payload: {
            jsonrpc: "2.0",
            id: id ?? null,
            result: {
              content: [{ type: "text", text: formatToolResultText(toolName, result) }],
              structuredContent: result,
              isError: false,
            },
          },
        };
      } catch (err) {
        // Per MCP Streamable HTTP JSON-RPC 2.0 spec, tool validation/execution failures return
        // HTTP 200 with result.isError=true and structuredContent.error (while REST /api/connector/v1/*
        // returns HTTP 4xx directly). Zero database writes or alerts occur on rejected calls.
        return {
          status: 200,
          payload: {
            jsonrpc: "2.0",
            id: id ?? null,
            result: {
              content: [{ type: "text", text: err.message || "Tool call failed" }],
              structuredContent: { ok: false, error: err.code || "tool_error", message: err.message || "Tool call failed" },
              isError: true,
            },
          },
        };
      }
    }
    if (isNotification) return null;
    return { status: 200, payload: { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } } };
  }

  async function handle(req, res, url) {
    const pathname = url.pathname;
    const method = req.method;

    // 1. Public OpenAPI 3.1.0 Spec
    if (pathname === "/openapi.json") {
      if (method === "OPTIONS") { res.writeHead(204, corsHeaders()); return res.end(); }
      if (method !== "GET" && method !== "HEAD") return sendJson(res, 405, { error: "method_not_allowed" });
      return sendJson(res, 200, openApiSpec);
    }

    // 2. Streamable HTTP MCP Transport (/mcp)
    if (pathname === "/mcp") {
      if (method === "OPTIONS") { res.writeHead(204, corsHeaders()); return res.end(); }
      const authCtx = oauth.authenticateBearer(req);
      if (!authCtx) return unauthorizedJson(res);
      if (authCtx.consentRequired) return consentRequiredJson(res);
      if (method === "GET") {
        return sendJson(res, 405, { error: "method_not_allowed", message: "Use POST /mcp with JSON-RPC 2.0 requests." });
      }
      if (method === "DELETE") {
        return sendJson(res, 200, { ok: true });
      }
      if (method !== "POST") {
        return sendJson(res, 405, { error: "method_not_allowed" });
      }
      const rawBuf = await readBody(req, 512 * 1024);
      let payload;
      try {
        payload = JSON.parse(rawBuf.toString("utf8") || "{}");
      } catch {
        return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      const surface = resolveSurface(req, "mcp");
      if (Array.isArray(payload)) {
        if (!payload.length) {
          return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch" } });
        }
        if (payload.length > MAX_MCP_BATCH) {
          return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: `Invalid Request: batch exceeds maximum of ${MAX_MCP_BATCH} items` } });
        }
        const responses = [];
        for (const item of payload) {
          const r = await handleJsonRpcMessage(item, authCtx, surface, res);
          if (r !== null) responses.push(r.payload);
        }
        if (!responses.length) {
          res.writeHead(202, { ...corsHeaders(), "Cache-Control": "no-store" });
          return res.end();
        }
        return sendJson(res, 200, responses);
      }
      const reply = await handleJsonRpcMessage(payload, authCtx, surface, res);
      if (reply === null) {
        res.writeHead(202, { ...corsHeaders(), "Cache-Control": "no-store" });
        return res.end();
      }
      if (reply.status === 403 && reply.requiredScope) {
        return insufficientScopeJson(res, reply.requiredScope, reply.payload?.id ?? null);
      }
      return sendJson(res, reply.status || 200, reply.payload);
    }

    // 3. ChatGPT / CLI REST Mirror (/api/connector/v1/*)
    if (pathname.startsWith("/api/connector/v1/")) {
      if (method === "OPTIONS") { res.writeHead(204, corsHeaders()); return res.end(); }
      const authCtx = oauth.authenticateBearer(req);
      if (!authCtx) return unauthorizedJson(res);
      if (authCtx.consentRequired) return consentRequiredJson(res);
      const matched = TOOL_SPECS.find(t => t.restPath === pathname);
      if (!matched) return sendJson(res, 404, { error: "not_found" });
      if (matched.method !== method) return sendJson(res, 405, { error: "method_not_allowed" });
      if (!oauth.hasScope(authCtx.scope, matched.requiredScope)) {
        return insufficientScopeJson(res, matched.requiredScope);
      }

      let args = Object.create(null);
      if (method === "GET") {
        for (const [k, v] of url.searchParams.entries()) {
          if (FORBIDDEN_KEYS.has(k)) return sendJson(res, 400, { error: "invalid_input", message: "Forbidden query parameter" });
          args[k] = v;
        }
      } else {
        const rawBuf = await readBody(req, 512 * 1024);
        try {
          const parsed = JSON.parse(rawBuf.toString("utf8") || "{}");
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return sendJson(res, 400, { error: "invalid_input", message: "Request body must be a JSON object" });
          }
          args = parsed;
        } catch {
          return sendJson(res, 400, { error: "bad_json", message: "Invalid JSON body" });
        }
      }
      const surface = resolveSurface(req, "connector");
      try {
        const result = await invokeTool(matched.name, authCtx.user, args, { surface, scope: authCtx.scope, res });
        return sendJson(res, 200, result);
      } catch (err) {
        const status = err.status || 500;
        return sendJson(res, status, { error: err.code || "tool_error", message: err.message || "Tool error" });
      }
    }

    return false;
  }

  return { handle, openApiSpec, TOOL_SPECS };
}

module.exports = {
  createMcpAndOpenApi,
  buildOpenApiSpec,
  TOOL_SPECS,
};
